package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// doorSpace is the Space over the inbox's texts door: a POST of one JSON object to
// <door url>/api/<call> (and, apart, the held socket at <door url>/api/socket: dialPush), with the door's service token in the two Access headers. It is the one
// file that talks to the space. It follows no redirect (a token that is wrong is sent to a
// sign-in page, and the token must never go anywhere else), reads at most a megabyte of an answer,
// and puts no body in an error: the door's own words about a shape it refused are a field name and
// what it wants, never a message.
type doorSpace struct {
	URL      string // https://<space host>/agent/texts
	ClientID string
	Secret   string
	// Account is the bridge's own id for the paired phone: the media and picture calls name it in their query (the JSON calls carry it in the body).
	Account  string
	HTTP     *http.Client
	FileHTTP *http.Client
}

var _ Space = (*doorSpace)(nil)

const (
	doorTimeout    = 30 * time.Second
	maxAnswerBytes = 1 << 20
)

// forAccount says which phone's files the media and picture calls are about.
func (d *doorSpace) forAccount(id string) *doorSpace {
	d.Account = id
	return d
}

func newDoorSpace(url, id, secret string) *doorSpace {
	return &doorSpace{
		URL:      strings.TrimRight(url, "/"),
		ClientID: id,
		Secret:   secret,
		HTTP: &http.Client{
			Timeout:       doorTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		// a file's way in or out has no client timeout of its own: the context bounds it (doorTimeoutFile, or a send's pictureStepTimeout)
		FileHTTP: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}
}

// doorTimeoutFile bounds one file's way in or out: a video may be 50 MB over a slow link, so it is longer than a JSON call's (the bridge's own
// context bounds a send's picture more tightly, pictureStepTimeout).
const doorTimeoutFile = 5 * time.Minute

// do is the ONE place a call's request is made (the socket's upgrade is dialPush, below): a POST to <door url>/api/<call> (with a query when the call has one), the service token in the two Access
// headers, and the body as given. It follows no redirect and reads at most `limit` bytes of the answer. A status other than 200 is a *SpaceError that
// carries the door's own words about a shape it refused (a field and what it wants), never a body of ours.
func (d *doorSpace) do(ctx context.Context, name string, query url.Values, contentType string, body []byte, limit int64, client *http.Client) (answer []byte, header http.Header, err error) {
	target := d.URL + "/api/" + name
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if rerr != nil {
		return nil, nil, &SpaceError{Call: name, Cause: errors.New("the request could not be made")}
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("CF-Access-Client-Id", d.ClientID)
	req.Header.Set("CF-Access-Client-Secret", d.Secret)
	resp, derr := client.Do(req)
	if derr != nil {
		// a url.Error quotes the address, which is public, never the headers; say only the kind
		kind := "network error"
		if errors.Is(derr, context.DeadlineExceeded) {
			kind = "timed out"
		} else if errors.Is(derr, context.Canceled) {
			kind = "stopped"
		}
		return nil, nil, &SpaceError{Call: name, Cause: errors.New(kind)}
	}
	defer resp.Body.Close()
	answer, rerr = io.ReadAll(io.LimitReader(resp.Body, limit))
	if rerr != nil {
		return nil, nil, &SpaceError{Call: name, Cause: errors.New("the answer could not be read")}
	}
	if resp.StatusCode != http.StatusOK {
		e := &SpaceError{Call: name, Status: resp.StatusCode}
		if resp.StatusCode == http.StatusUnprocessableEntity {
			var refused struct {
				Error string `json:"error"`
			}
			if json.Unmarshal(answer, &refused) == nil {
				e.Detail = clipUTF16(plainName(refused.Error, 300), 300)
			}
		}
		return nil, nil, e
	}
	return answer, resp.Header, nil
}

// call POSTs one JSON body to one call and decodes the answer into out.
func (d *doorSpace) call(ctx context.Context, name string, body, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return &SpaceError{Call: name, Cause: errors.New("the request could not be made")}
	}
	answer, _, derr := d.do(ctx, name, nil, "application/json", raw, maxAnswerBytes, d.HTTP)
	if derr != nil {
		return derr
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(answer, out); err != nil {
		return &SpaceError{Call: name, Status: http.StatusOK, Detail: "the answer was not what the contract says"}
	}
	return nil
}

func (d *doorSpace) Push(ctx context.Context, p wirePush) (pushResult, error) {
	var r pushResult
	err := d.call(ctx, "push", p, &r)
	return r, err
}

func (d *doorSpace) Work(ctx context.Context, w wireWorkRequest) (wireWork, error) {
	var r wireWork
	err := d.call(ctx, "work", w, &r)
	if r.LeftOut == nil {
		r.LeftOut = []string{}
	}
	return r, err
}

func (d *doorSpace) Outcomes(ctx context.Context, o wireOutcomes) (outcomesResult, error) {
	var r outcomesResult
	err := d.call(ctx, "outcomes", o, &r)
	return r, err
}

func (d *doorSpace) Events(ctx context.Context, e wireEvents) (eventsResult, error) {
	var r eventsResult
	err := d.call(ctx, "events", e, &r)
	return r, err
}

func (d *doorSpace) Status(ctx context.Context, s wireStatus) error {
	return d.call(ctx, "status", s, nil)
}

// Media puts one file's bytes in the space's hands: the body is the file with its length, the query names whose it is. The space answers `{ "kept": true }`.
func (d *doorSpace) Media(ctx context.Context, chatID, id string, data []byte) error {
	fctx, cancel := context.WithTimeout(ctx, doorTimeoutFile)
	defer cancel()
	q := url.Values{"account": {d.Account}, "chat": {chatID}, "id": {id}}
	_, _, err := d.do(fctx, "media", q, "application/octet-stream", data, maxAnswerBytes, d.FileHTTP)
	return err
}

// Picture asks for the bytes of the picture of a send this bridge was offered. The answer is the bytes (at most `max`, and one more is read so a longer one is seen) and the type the space says they are.
func (d *doorSpace) Picture(ctx context.Context, messageID, key string, max int) ([]byte, string, error) {
	fctx, cancel := context.WithTimeout(ctx, pictureStepTimeout)
	defer cancel()
	q := url.Values{"account": {d.Account}, "message": {messageID}, "key": {key}}
	data, header, err := d.do(fctx, "picture", q, "application/json", nil, int64(max)+1, d.FileHTTP)
	if err != nil {
		return nil, "", err
	}
	return data, header.Get("Content-Type"), nil
}

// ---- the held socket ----

// socketMaxFrame bounds a frame the space may send: the nudge is a few bytes, and nothing longer is ever read.
const socketMaxFrame = 4096

// socketURL is the door's socket address: the door's own path and `/api/socket`, with https made wss. It says false for an address that is neither https nor (for a test on this machine) http.
func (d *doorSpace) socketURL() (string, bool) {
	switch {
	case strings.HasPrefix(d.URL, "https://"):
		return "wss://" + strings.TrimPrefix(d.URL, "https://") + "/api/socket", true
	case strings.HasPrefix(d.URL, "http://"):
		return "ws://" + strings.TrimPrefix(d.URL, "http://") + "/api/socket", true
	}
	return "", false
}

// dialPush opens the held socket (push.go): one upgrade request to <door url>/api/socket with the service token in the two Access headers, and no Origin, cookie or other header. It follows no
// redirect (a token that is wrong is sent to a sign-in page, and the token must never go anywhere else) and tells a refusal by its status alone: an error never names the address or a header.
func (d *doorSpace) dialPush(ctx context.Context) (pushConn, error) {
	target, ok := d.socketURL()
	if !ok {
		return nil, &SpaceError{Call: "socket", Cause: errors.New("the door's address is not one a socket can be made to")}
	}
	dialer := websocket.Dialer{HandshakeTimeout: doorTimeout, Proxy: http.ProxyFromEnvironment}
	header := http.Header{}
	header.Set("CF-Access-Client-Id", d.ClientID)
	header.Set("CF-Access-Client-Secret", d.Secret)
	c, resp, err := dialer.DialContext(ctx, target, header)
	if err != nil {
		if resp != nil {
			_ = resp.Body.Close()
			return nil, &SpaceError{Call: "socket", Status: resp.StatusCode}
		}
		kind := "network error"
		if errors.Is(err, context.DeadlineExceeded) {
			kind = "timed out"
		} else if errors.Is(err, context.Canceled) {
			kind = "stopped"
		}
		return nil, &SpaceError{Call: "socket", Cause: errors.New(kind)}
	}
	c.SetReadLimit(socketMaxFrame)
	return &doorSocket{c: c}, nil
}

// doorSocket is one open socket, as push.go's pushConn: text frames in and out. A write waits at most a few seconds; Close may be called from another goroutine and ends a Read that is blocked.
type doorSocket struct {
	c  *websocket.Conn
	mu sync.Mutex // one writer at a time
}

func (s *doorSocket) Read() (string, error) {
	for {
		kind, data, err := s.c.ReadMessage()
		if err != nil {
			return "", err
		}
		if kind == websocket.TextMessage {
			return string(data), nil
		}
	}
}

func (s *doorSocket) Send(text string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return s.c.WriteMessage(websocket.TextMessage, []byte(text))
}

func (s *doorSocket) Close(code int, reason string) {
	_ = s.c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = s.c.Close()
}

// describeSpaceError is the line for the log: what failed, with no body and no word of a message.
func describeSpaceError(err error) string {
	var se *SpaceError
	if errors.As(err, &se) {
		return se.Error()
	}
	return fmt.Sprintf("the space could not be reached (%v)", err)
}
