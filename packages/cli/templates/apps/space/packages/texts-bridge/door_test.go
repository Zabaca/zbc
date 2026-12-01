package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	doorID     = "door-client-id-0123456789"
	doorSecret = "door-client-secret-abcdefghijklmnopqrstuvwx"
)

// ---- the door adapter against a real HTTP server ----

func TestTheDoorSendsEachCallAsOneJSONPostWithTheTokenAndNothingElse(t *testing.T) {
	var got struct {
		path, method, ctype, id, secret string
		body                            []byte
		other                           http.Header
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path, got.method, got.ctype = r.URL.Path, r.Method, r.Header.Get("Content-Type")
		got.id, got.secret = r.Header.Get("CF-Access-Client-Id"), r.Header.Get("CF-Access-Client-Secret")
		got.body, _ = io.ReadAll(r.Body)
		got.other = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"stored":1,"repeated":0,"leftOut":0,"groups":0,"skipped":0,"leftOutChats":[]}`))
	}))
	defer srv.Close()
	d := newDoorSpace(srv.URL+"/agent/texts/", doorID, doorSecret)
	push := wirePush{Account: wireAccount{ID: "phone-1"}, Chats: []wireChat{{ID: "c1", Kind: kindPerson, Name: "n", Address: "+12025550101"}}, Messages: []wireMessage{{ChatID: "c1", ID: "m1", At: "2026-01-05T17:03:09.000Z", Text: "hi"}}}
	res, err := d.Push(context.Background(), push)
	if err != nil || res.Stored != 1 {
		t.Fatalf("%+v %v", res, err)
	}
	want, _ := json.Marshal(push)
	if got.path != "/agent/texts/api/push" || got.method != "POST" || got.ctype != "application/json" || got.id != doorID || got.secret != doorSecret || string(got.body) != string(want) {
		t.Errorf("sent %+v", got)
	}
	for _, h := range []string{"Authorization", "Cookie"} {
		if got.other.Get(h) != "" {
			t.Errorf("sent a %s header", h)
		}
	}
	// each other call goes to its own path
	paths := map[string]string{}
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths[r.URL.Path] = "x"
		_, _ = w.Write([]byte(`{"leftOut":["c9"],"owed":[{"kind":"fill","chatId":"c9","days":30}],"settled":0,"unknown":0,"state":"live"}`))
	}))
	defer srv2.Close()
	d2 := newDoorSpace(srv2.URL, doorID, doorSecret)
	w, err := d2.Work(context.Background(), wireWorkRequest{Account: wireAccount{ID: "phone-1"}, Newest: true})
	if err != nil || len(w.LeftOut) != 1 || len(w.Owed) != 1 || w.Owed[0].Days != 30 {
		t.Fatalf("%+v %v", w, err)
	}
	if _, err := d2.Outcomes(context.Background(), wireOutcomes{Account: wireAccount{ID: "phone-1"}}); err != nil {
		t.Fatal(err)
	}
	if err := d2.Status(context.Background(), wireStatus{Account: wireAccount{ID: "phone-1"}, State: stateLive}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"/api/work", "/api/outcomes", "/api/status"} {
		if paths[p] == "" {
			t.Errorf("no call to %s", p)
		}
	}
}

func TestTheDoorNeverFollowsARedirectSoTheTokenGoesNowhereElse(t *testing.T) {
	var reached atomic.Int32
	elsewhere := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
		if r.Header.Get("CF-Access-Client-Secret") != "" {
			t.Error("the token followed a redirect")
		}
	}))
	defer elsewhere.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, elsewhere.URL+"/login", http.StatusFound)
	}))
	defer srv.Close()
	d := newDoorSpace(srv.URL, doorID, doorSecret)
	err := d.Status(context.Background(), wireStatus{Account: wireAccount{ID: "p"}, State: stateLive})
	se, ok := err.(*SpaceError)
	if !ok || se.Status != http.StatusFound || se.Transient() {
		t.Fatalf("%v", err)
	}
	if reached.Load() != 0 {
		t.Error("the redirect was followed")
	}
}

func TestTheDoorsAnswersAreClassifiedForTheBridgeAndNeverQuoteABody(t *testing.T) {
	answer := func(status int, body string) error {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
		}))
		defer srv.Close()
		_, err := newDoorSpace(srv.URL, doorID, doorSecret).Push(context.Background(), wirePush{})
		return err
	}
	if e := answer(422, `{"error":"messages[3].text: text, at most 20000 characters"}`).(*SpaceError); !e.Refused() || e.Transient() || !strings.Contains(e.Detail, "messages[3].text") {
		t.Errorf("%+v", e)
	}
	if e := answer(409, `{"error":"x"}`).(*SpaceError); !e.WrongAccount() || e.Transient() {
		t.Errorf("%+v", e)
	}
	for _, s := range []int{500, 502, 503, 429, 408} {
		if e := answer(s, "secret words in a body").(*SpaceError); !e.Transient() || strings.Contains(e.Error(), "secret words") {
			t.Errorf("%d: %+v", s, e)
		}
	}
	for _, s := range []int{401, 403, 404} {
		if e := answer(s, "x").(*SpaceError); e.Transient() || e.Refused() {
			t.Errorf("%d: %+v", s, e)
		}
	}
	if e := answer(200, "not json").(*SpaceError); e.Status != 200 || e.Detail == "" {
		t.Errorf("%+v", e)
	}
}

func TestTheDoorNotAnsweringIsATransientFailureThatQuotesNoAddressOrToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(300 * time.Millisecond) }))
	defer srv.Close()
	d := newDoorSpace(srv.URL, doorID, doorSecret)
	d.HTTP.Timeout = 50 * time.Millisecond
	err := d.Status(context.Background(), wireStatus{Account: wireAccount{ID: "p"}, State: stateLive})
	se, ok := err.(*SpaceError)
	if !ok || !se.Transient() || strings.Contains(err.Error(), doorSecret) || strings.Contains(err.Error(), "127.0.0.1") {
		t.Fatalf("%v", err)
	}
	closed := newDoorSpace("http://127.0.0.1:1", doorID, doorSecret)
	if e, ok := closed.Status(context.Background(), wireStatus{}).(*SpaceError); !ok || !e.Transient() {
		t.Errorf("%v", e)
	}
}

// ---- the session on the volume ----

func TestTheVolumeStartsFromTheSeedKeepsWhatTheLibraryRefreshedAndTakesANewPairing(t *testing.T) {
	dir := t.TempDir()
	v := volumeStore{Dir: dir}
	seed1 := []byte(`{"pairing":"one"}`)

	if _, err := v.Load(nil); err == nil || err != errNoSession {
		t.Fatalf("no seed and no volume: %v", err)
	}
	got, err := v.Load(seed1)
	if err != nil || string(got) != string(seed1) {
		t.Fatalf("%s %v", got, err)
	}
	// the library refreshes it; the next start has the refreshed one, though the Secret still holds the seed
	if err := v.Save([]byte(`{"pairing":"one","token":"fresh"}`)); err != nil {
		t.Fatal(err)
	}
	got, _ = v.Load(seed1)
	if string(got) != `{"pairing":"one","token":"fresh"}` {
		t.Fatalf("the refreshed session was lost: %s", got)
	}
	// and with no seed at all
	if got, _ := v.Load(nil); string(got) != `{"pairing":"one","token":"fresh"}` {
		t.Fatalf("%s", got)
	}
	// the owner signs in again and applies it: the new pairing wins over the old session
	seed2 := []byte(`{"pairing":"two"}`)
	got, _ = v.Load(seed2)
	if string(got) != string(seed2) {
		t.Fatalf("a new pairing was ignored: %s", got)
	}
	got, _ = v.Load(seed2)
	if string(got) != string(seed2) {
		t.Fatalf("%s", got)
	}

	for _, name := range []string{sessionFile, seedFile} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", name, info, err)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(dir, seedFile)); strings.Contains(string(b), "pairing") || len(b) != 64 {
		t.Error("the seed file holds more than the seed's hash")
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Errorf("a temporary file was left: %s", e.Name())
		}
	}
}

func TestAVolumeThatCannotBeWrittenSaysSoWithoutAPathOrTheSession(t *testing.T) {
	v := volumeStore{Dir: filepath.Join(t.TempDir(), "missing")}
	err := v.Save([]byte(fakeSessionJSON()))
	if err == nil || strings.Contains(err.Error(), "missing") || strings.Contains(err.Error(), fakeToken) {
		t.Fatalf("%v", err)
	}
}
