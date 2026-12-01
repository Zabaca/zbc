package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The door's two calls that carry a file, against a real HTTP server.

func TestAFileGoesInAsTheBodyOfOnePostWithItsQueryAndTheTokenAndNothingElse(t *testing.T) {
	var got struct {
		path, method, ctype, id, secret, length, query string
		body                                           []byte
		other                                          http.Header
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path, got.method, got.ctype, got.query = r.URL.Path, r.Method, r.Header.Get("Content-Type"), r.URL.RawQuery
		got.id, got.secret = r.Header.Get("CF-Access-Client-Id"), r.Header.Get("CF-Access-Client-Secret")
		got.length = r.Header.Get("Content-Length")
		got.body, _ = io.ReadAll(r.Body)
		got.other = r.Header.Clone()
		_, _ = w.Write([]byte(`{"kept":true,"size":5}`))
	}))
	defer srv.Close()
	d := newDoorSpace(srv.URL+"/agent/texts/", doorID, doorSecret).forAccount("phone-1")
	if err := d.Media(context.Background(), "c-1", "m~2", []byte("bytes")); err != nil {
		t.Fatal(err)
	}
	if got.path != "/agent/texts/api/media" || got.method != "POST" || got.ctype != "application/octet-stream" || got.id != doorID || got.secret != doorSecret || string(got.body) != "bytes" || got.length != "5" {
		t.Errorf("sent %+v", got)
	}
	if got.query != "account=phone-1&chat=c-1&id=m~2" {
		t.Errorf("the query is %q", got.query)
	}
	for _, h := range []string{"Authorization", "Cookie"} {
		if got.other.Get(h) != "" {
			t.Errorf("sent a %s header", h)
		}
	}
}

func TestAFileTheSpaceRefusesIsAnErrorTheBridgeCanTellAndNeverQuotesABody(t *testing.T) {
	for _, status := range []int{409, 413, 422, 503} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":"words of a stranger"}`))
		}))
		err := newDoorSpace(srv.URL, doorID, doorSecret).forAccount("p").Media(context.Background(), "c", "m", []byte("x"))
		srv.Close()
		se, ok := err.(*SpaceError)
		if !ok || se.Status != status {
			t.Errorf("%d: %v", status, err)
			continue
		}
		// only the parser's own words about a shape it refused (422) are kept; a body of any other answer is never in an error
		if status != 422 && strings.Contains(err.Error(), "stranger") {
			t.Errorf("%d: the answer's body is in the error: %v", status, err)
		}
	}
}

func TestAPictureComesBackAsBytesWithTheTypeAndIsCappedAtTheLimit(t *testing.T) {
	var got struct{ path, query string }
	body := []byte("\x89PNG\r\n\x1a\nthe picture")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path, got.query = r.URL.Path, r.URL.RawQuery
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(body)
	}))
	defer srv.Close()
	d := newDoorSpace(srv.URL, doorID, doorSecret).forAccount("phone-1")
	data, typ, err := d.Picture(context.Background(), "d-1", keyA, pictureMax)
	if err != nil || typ != "image/png" || string(data) != string(body) {
		t.Fatalf("%q %q %v", data, typ, err)
	}
	if got.path != "/api/picture" || got.query != "account=phone-1&key="+keyA+"&message=d-1" {
		t.Errorf("asked for %+v", got)
	}
	// an answer longer than the most that goes out is read one byte past it, which is how the bridge sees it is too long
	big, _, err := d.Picture(context.Background(), "d-1", keyA, 4)
	if err != nil || len(big) != 5 {
		t.Errorf("a capped read gave %d bytes, %v", len(big), err)
	}
	refused := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(409) }))
	defer refused.Close()
	if _, _, err := newDoorSpace(refused.URL, doorID, doorSecret).forAccount("p").Picture(context.Background(), "d", keyA, pictureMax); err == nil {
		t.Error("a refusal was not an error")
	}
}
