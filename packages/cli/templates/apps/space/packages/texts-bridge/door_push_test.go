package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The door's one more way in: the held socket (door.go dialPush), against a real server on this machine's loopback address standing in for the space's door. What this shows: the service token reaches
// the server in Access's two headers on the upgrade request (the one thing Access reads), at the door's own path and nowhere else, a redirect is never followed (the token goes nowhere else), the frames
// are read and written as text, a refusal is told by its status alone and never names an address or a header, and closing ends a blocked read. The space's own side (its object, its door, Access) is not here:
// that is the hand test on the real gate.

var upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

func TestTheSocketIsMadeAtTheDoorsOwnPathWithTheTokenInAccessesTwoHeadersAndNothingElse(t *testing.T) {
	var mu sync.Mutex
	var path, id, secret, auth, cookie, origin string
	frames := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		path, id, secret = r.URL.Path, r.Header.Get("CF-Access-Client-Id"), r.Header.Get("CF-Access-Client-Secret")
		auth, cookie, origin = r.Header.Get("Authorization"), r.Header.Get("Cookie"), r.Header.Get("Origin")
		mu.Unlock()
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		_ = c.WriteMessage(websocket.TextMessage, []byte(`{"t":"nudge"}`))
		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				return
			}
			frames <- string(data)
		}
	}))
	defer srv.Close()
	d := newDoorSpace(srv.URL+"/agent/texts/", doorID, doorSecret)
	conn, err := d.dialPush(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(1000, "done")

	frame, err := conn.Read()
	if err != nil || frame != `{"t":"nudge"}` {
		t.Fatalf("read %q, %v", frame, err)
	}
	if err := conn.Send("ping"); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-frames:
		if got != "ping" {
			t.Errorf("the server read %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the server read nothing")
	}
	mu.Lock()
	defer mu.Unlock()
	if path != "/agent/texts/api/socket" {
		t.Errorf("the socket was made at %q", path)
	}
	if id != doorID || secret != doorSecret {
		t.Error("the token did not arrive in Access's two headers")
	}
	if auth != "" || cookie != "" || origin != "" {
		t.Errorf("sent more than the token: authorization %q, cookie %q, origin %q", auth, cookie, origin)
	}
}

func TestACloseEndsAReadThatIsBlocked(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	conn, err := newDoorSpace(srv.URL+"/agent/texts", doorID, doorSecret).dialPush(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() {
		_, err := conn.Read()
		ended <- err
	}()
	time.Sleep(30 * time.Millisecond)
	conn.Close(1000, "stopping")
	select {
	case err := <-ended:
		if err == nil {
			t.Error("the read returned no error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the read was not ended by the close")
	}
}

func TestARefusedUpgradeIsToldByItsStatusAloneNeverByTheAddressOrTheToken(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusForbidden, http.StatusMethodNotAllowed, http.StatusServiceUnavailable} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "the body says "+doorSecret, status)
		}))
		_, err := newDoorSpace(srv.URL+"/agent/texts", doorID, doorSecret).dialPush(context.Background())
		srv.Close()
		if err == nil {
			t.Fatalf("%d: no error", status)
		}
		msg := err.Error()
		if !strings.Contains(msg, http.StatusText(status)) && !strings.Contains(msg, "answered") {
			t.Errorf("%d: the error does not say what happened: %q", status, msg)
		}
		for _, secret := range []string{doorID, doorSecret, "127.0.0.1", "/agent/texts"} {
			if strings.Contains(msg, secret) {
				t.Errorf("%d: the error carries %q: %q", status, secret, msg)
			}
		}
	}
}

func TestARedirectIsNeverFollowedSoTheTokenGoesNowhereElse(t *testing.T) {
	var elsewhere sync.Mutex
	var seen []http.Header
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		elsewhere.Lock()
		seen = append(seen, r.Header.Clone())
		elsewhere.Unlock()
		if c, err := upgrader.Upgrade(w, r, nil); err == nil {
			c.Close()
		}
	}))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/signin", http.StatusFound)
	}))
	defer srv.Close()
	if _, err := newDoorSpace(srv.URL+"/agent/texts", doorID, doorSecret).dialPush(context.Background()); err == nil {
		t.Fatal("a redirect was taken for a socket")
	}
	elsewhere.Lock()
	defer elsewhere.Unlock()
	if len(seen) != 0 {
		t.Errorf("the redirect was followed: %d request(s) reached the other host", len(seen))
	}
}

func TestAnAddressThatIsNotAnHttpsDoorIsNotDialed(t *testing.T) {
	for _, bad := range []string{"", "ftp://space.example/agent/texts", "space.example/agent/texts"} {
		if _, err := newDoorSpace(bad, doorID, doorSecret).dialPush(context.Background()); err == nil {
			t.Errorf("%q was dialed", bad)
		}
	}
}

func TestTheSocketAddressIsTheDoorsOwnWithWssForHttps(t *testing.T) {
	cases := map[string]string{
		"https://space.example/agent/texts":    "wss://space.example/agent/texts/api/socket",
		"https://space.example/agent/texts///": "wss://space.example/agent/texts/api/socket",
		"http://127.0.0.1:9/agent/texts":       "ws://127.0.0.1:9/agent/texts/api/socket",
	}
	for door, want := range cases {
		if got, ok := newDoorSpace(door, doorID, doorSecret).socketURL(); !ok || got != want {
			t.Errorf("%q gave %q, %v", door, got, ok)
		}
	}
}
