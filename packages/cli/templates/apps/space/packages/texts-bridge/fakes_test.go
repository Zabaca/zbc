package main

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"time"
)

// Made-up secrets: every test that prints checks none of these reaches the output.
const (
	fakeSID     = "SID-secret-value-0123456789"
	fakeSAPISID = "SAPISID-secret-value-9876543210"
	fakeToken   = "dGFjaHlvbi10b2tlbi1zZWNyZXQtYWJjZGVm"
)

var fakeSecrets = []string{fakeSID, fakeSAPISID, fakeToken}

func fakeCookies() map[string]string {
	return map[string]string{"SID": fakeSID, "SAPISID": fakeSAPISID, "HSID": "HSID-secret-value-1111111"}
}

func fakeSessionJSON() []byte {
	return []byte(`{"tachyon_token":"` + fakeToken + `","tachyon_expiry":"2026-11-25T10:00:00Z","tachyon_ttl":86400000000,"cookies":{"SID":"` + fakeSID + `","SAPISID":"` + fakeSAPISID + `"},"pairing_id":"p-1"}`)
}

// lockedBuffer is a buffer a test may read while the bridge, which prints from several goroutines, writes.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

type testOut struct {
	*Out
	stdout, stderr *lockedBuffer
}

func newTestOut() testOut {
	o, e := &lockedBuffer{}, &lockedBuffer{}
	return testOut{Out: NewOut(o, e), stdout: o, stderr: e}
}

func (t testOut) all() string { return t.stdout.String() + t.stderr.String() }

// memStore is a Store in memory.
type memStore struct {
	mu     sync.Mutex
	values map[string][]byte
	setErr error
	sets   int
}

func newMemStore() *memStore { return &memStore{values: map[string][]byte{}} }

func (m *memStore) Get(key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.values[key]
	if !ok {
		return nil, errors.New("no such key")
	}
	return v, nil
}

func (m *memStore) Set(key string, value []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.setErr != nil {
		return m.setErr
	}
	m.sets++
	m.values[key] = append([]byte(nil), value...)
	return nil
}

// fakePairing and fakeGateway stand in for Google.
type fakePairing struct {
	emoji     string
	finish    func(ctx context.Context) ([]byte, error)
	abandoned bool
	unpaired  bool
	unpairErr error
}

func (p *fakePairing) Emoji() string { return p.emoji }
func (p *fakePairing) Finish(ctx context.Context) ([]byte, error) {
	return p.finish(ctx)
}
func (p *fakePairing) Abandon(context.Context) { p.abandoned = true }
func (p *fakePairing) Unpair(context.Context) error {
	p.unpaired = true
	return p.unpairErr
}

type fakeGateway struct {
	startErr   error
	pairing    *fakePairing
	gotCookies map[string]string

	openErr error
	session *fakeSession
	opened  [][]byte
}

func (g *fakeGateway) StartPairing(_ context.Context, cookies map[string]string) (Pairing, error) {
	g.gotCookies = cookies
	if g.startErr != nil {
		return nil, g.startErr
	}
	return g.pairing, nil
}

func (g *fakeGateway) Open(_ context.Context, session []byte) (Session, error) {
	g.opened = append(g.opened, session)
	if g.openErr != nil {
		return nil, g.openErr
	}
	return g.session, nil
}

type fakeSession struct {
	ready    Ready
	convs    ConvList
	convsErr error
	msgs     []MsgInfo
	asked    struct {
		conv string
		n    int
		text bool
	}
	history map[string]History
	live    []LiveEvent
	current []byte
	events  map[string]int
	fatal   string
	closed  bool
}

func (s *fakeSession) WaitReady(context.Context, time.Duration) Ready  { return s.ready }
func (s *fakeSession) Conversations(context.Context) (ConvList, error) { return s.convs, s.convsErr }
func (s *fakeSession) Messages(_ context.Context, id string, n int, text bool) ([]MsgInfo, error) {
	s.asked.conv, s.asked.n, s.asked.text = id, n, text
	out := make([]MsgInfo, len(s.msgs))
	copy(out, s.msgs)
	for i := range out {
		if !text {
			out[i].Text = ""
		}
	}
	return out, nil
}
func (s *fakeSession) History(_ context.Context, id string, since time.Time, _ int) (History, error) {
	h := s.history[id]
	var kept []RawMsg
	for _, m := range h.Msgs {
		if !m.Info.At.Before(since) {
			kept = append(kept, m)
		}
	}
	h.Msgs = kept
	return h, nil
}
func (s *fakeSession) Live() []LiveEvent        { return s.live }
func (s *fakeSession) Current() ([]byte, error) { return s.current, nil }
func (s *fakeSession) Events() map[string]int   { return s.events }
func (s *fakeSession) Fatal() string            { return s.fatal }
func (s *fakeSession) Close()                   { s.closed = true }

func containsAny(s string, needles []string) (string, bool) {
	for _, n := range needles {
		if strings.Contains(s, n) {
			return n, true
		}
	}
	return "", false
}
