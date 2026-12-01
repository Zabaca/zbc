package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

func probeFixture() (*fakeGateway, *memStore, *fakeSession) {
	store := newMemStore()
	store.values[sessionKey] = fakeSessionJSON()
	t0 := time.Date(2026, 11, 24, 9, 0, 0, 0, time.Local)
	sess := &fakeSession{
		ready: Ready{Active: true, Waited: 3 * time.Second},
		convs: ConvList{Pages: 2, Items: []ConvInfo{
			{ID: "1", Name: "Alice Example", Kind: "rcs", Last: t0},
			{ID: "2", Name: "Alice and friends", Kind: "rcs", Group: true, Last: t0.Add(time.Hour)},
			{ID: "3", Name: "Bob", Kind: "sms", Last: t0},
			{ID: "4", Name: "Short code", Kind: "sms", Last: t0},
			{ID: "5", Name: "Carol", Kind: "unknown", Group: true, Last: t0},
		}},
		msgs: []MsgInfo{
			{At: t0, Out: false, Kind: "text", Readable: "yes", Len: 11, Status: "INCOMING_COMPLETE", Text: "hello there"},
			{At: t0.Add(-time.Minute), Out: true, Kind: "media", Readable: "n/a", Len: 0, Status: "OUTGOING_DELIVERED"},
			{At: t0.Add(-time.Hour), Out: false, Kind: "empty", Readable: "no", Len: 0, Status: "INCOMING_FAILED_TO_DECRYPT"},
		},
		current: fakeSessionJSON(),
		events:  map[string]int{"alert BROWSER_ACTIVE": 1},
	}
	return &fakeGateway{session: sess}, store, sess
}

func TestCountsSplitByKindAndShape(t *testing.T) {
	_, _, sess := probeFixture()
	c := countConversations(sess.convs.Items)
	if c.N["rcs"] != [2]int{1, 1} || c.N["sms"] != [2]int{2, 0} || c.N["unknown"] != [2]int{0, 1} {
		t.Fatalf("%v", c.N)
	}
}

func TestProbePrintsCountsAndNeverTheWordsUnlessAsked(t *testing.T) {
	out := newTestOut()
	g, store, sess := probeFixture()
	code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, Chat: "alice"})
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out.all())
	}
	text := out.all()
	if strings.Contains(text, "hello there") {
		t.Fatalf("the words were printed without --show-text:\n%s", text)
	}
	if sess.asked.text {
		t.Fatal("the words must not even be fetched into memory without --show-text")
	}
	for _, want := range []string{"Conversations the phone lists (inbox folder): 5", "RCS", "SMS", "INCOMING_FAILED_TO_DECRYPT", "OUTGOING_DELIVERED"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in:\n%s", want, text)
		}
	}
	// the chat name is never printed
	for _, name := range []string{"Alice Example", "Alice and friends", "Bob", "Carol"} {
		if strings.Contains(text, name) {
			t.Errorf("a conversation name was printed: %q", name)
		}
	}
	// two chats match "alice": the most recent (the group) is read
	if sess.asked.conv != "2" || sess.asked.n != 5 {
		t.Fatalf("asked for %+v", sess.asked)
	}
	if !strings.Contains(text, "2 match(es)") {
		t.Errorf("should say how many chats matched:\n%s", text)
	}
	if !sess.closed {
		t.Error("the session must be closed")
	}
}

func TestProbeShowsWordsWithShowText(t *testing.T) {
	out := newTestOut()
	g, store, sess := probeFixture()
	runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, Chat: "bob", ShowText: true})
	if !sess.asked.text || !strings.Contains(out.stdout.String(), "hello there") {
		t.Fatalf("--show-text should print the words:\n%s", out.all())
	}
}

func TestProbePrintsNoSecretEvenWhenAnErrorQuotesOne(t *testing.T) {
	out := newTestOut()
	g, store, _ := probeFixture()
	g.openErr = errTest("could not connect with " + fakeToken + " and cookie " + fakeSID)
	if code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store}); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if secret, leaked := containsAny(out.all(), fakeSecrets); leaked {
		t.Fatalf("leaked %q\n%s", secret, out.all())
	}
}

func TestProbeSaysWhichCookiesAreStoredByNameOnly(t *testing.T) {
	out := newTestOut()
	g, store, _ := probeFixture()
	runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store})
	if !strings.Contains(out.stdout.String(), "SAPISID") || !strings.Contains(out.stdout.String(), "2 cookies") {
		t.Fatalf("cookie names should be listed:\n%s", out.stdout.String())
	}
	if secret, leaked := containsAny(out.all(), fakeSecrets); leaked {
		t.Fatalf("leaked %q", secret)
	}
}

func TestProbeStoresARefreshedSessionAndSaysWhatChanged(t *testing.T) {
	out := newTestOut()
	g, store, sess := probeFixture()
	sess.current = []byte(strings.Replace(string(fakeSessionJSON()), `"SID":"`+fakeSID+`"`, `"SID":"rotated-sid-value-000111","SIDCC":"new-cookie-value-2222"`, 1))
	sess.current = []byte(strings.Replace(string(sess.current), `"tachyon_expiry":"2026-11-25T10:00:00Z"`, `"tachyon_expiry":"2026-11-26T10:00:00Z"`, 1))
	runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store})
	text := out.all()
	for _, want := range []string{"tachyon_expiry", "rotated SID", "new SIDCC", "Stored the refreshed session"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q:\n%s", want, text)
		}
	}
	if string(store.values[sessionKey]) != string(sess.current) {
		t.Fatal("the refreshed session was not written back")
	}
	if _, leaked := containsAny(text, append(fakeSecrets, "rotated-sid-value-000111", "new-cookie-value-2222")); leaked {
		t.Fatalf("a value leaked into the diff:\n%s", text)
	}
}

func TestProbeNoSaveLeavesTheStoredSessionAlone(t *testing.T) {
	out := newTestOut()
	g, store, sess := probeFixture()
	sess.current = []byte(strings.Replace(string(fakeSessionJSON()), `"pairing_id":"p-1"`, `"pairing_id":"p-2"`, 1))
	runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, NoSave: true})
	if store.sets != 0 {
		t.Fatal("--no-save wrote the session")
	}
	if !strings.Contains(out.stdout.String(), "NOT stored") {
		t.Fatal(out.stdout.String())
	}
}

func TestProbeWithAnUnchangedSessionWritesNothing(t *testing.T) {
	out := newTestOut()
	g, store, _ := probeFixture()
	runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store})
	if store.sets != 0 {
		t.Fatal("nothing changed, so nothing should be written")
	}
}

func TestProbeReportsADeadSession(t *testing.T) {
	out := newTestOut()
	g, store, sess := probeFixture()
	sess.fatal = "Google logged the session out"
	if code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store}); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !strings.Contains(out.stderr.String(), "Google logged the session out") {
		t.Fatal(out.stderr.String())
	}
}

func TestProbeWithNoStoredSessionSaysToSignIn(t *testing.T) {
	out := newTestOut()
	g, _, _ := probeFixture()
	if code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: newMemStore()}); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !strings.Contains(out.stderr.String(), "sign-in") {
		t.Fatal(out.stderr.String())
	}
}

func TestProbeWithNoMatchingChatSaysSo(t *testing.T) {
	out := newTestOut()
	g, store, sess := probeFixture()
	if code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, Chat: "zebra"}); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if sess.asked.conv != "" {
		t.Fatal("no chat should have been read")
	}
}

func TestSessionFactsGivesNamesAndExpiryNotValues(t *testing.T) {
	f := sessionFacts(fakeSessionJSON())
	if strings.Join(f.Cookies, ",") != "SAPISID,SID" {
		t.Fatalf("%v", f.Cookies)
	}
	if !f.Expiry.Equal(time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC)) || f.TTL != 24*time.Hour {
		t.Fatalf("%v %v", f.Expiry, f.TTL)
	}
	for _, field := range f.Fields {
		if strings.Contains(field, fakeToken) {
			t.Fatal("a value in the field list")
		}
	}
}

type errTest string

func (e errTest) Error() string { return string(e) }

func TestProbeSaysWhichFileItReadTheSessionFrom(t *testing.T) {
	out := newTestOut()
	g, store, _ := probeFixture()
	runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, File: "/repo/secrets.yaml"})
	if !strings.Contains(out.stdout.String(), "Session read from /repo/secrets.yaml") {
		t.Fatal(out.stdout.String())
	}
}
