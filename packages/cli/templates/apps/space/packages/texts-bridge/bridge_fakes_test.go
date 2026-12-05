package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// ---- the phone, made from what the real phone gave (testdata/recorded) ----

// recordedCase is one recorded conversation with its messages, as the library made them, and what
// the bridge's mapping makes of them.
type recordedCase struct {
	Name  string
	Conv  *gmproto.Conversation
	Msgs  []*gmproto.Message // as recorded: newest first
	Chat  Chat
	Texts []TextMsg // the mapped messages, system lines left out
}

func loadRecorded(t *testing.T) []recordedCase {
	t.Helper()
	m := recordedManifest(t)
	var out []recordedCase
	for _, c := range m.Cases {
		data, err := os.ReadFile(filepath.Join(recordedDir, filepath.FromSlash(c.Conversation)))
		if err != nil {
			t.Fatal(err)
		}
		conv := &gmproto.Conversation{}
		if err := proto.Unmarshal(data, conv); err != nil {
			t.Fatal(err)
		}
		rc := recordedCase{Name: c.Name, Conv: conv, Chat: chatFromConversation(conv)}
		for _, mm := range c.Messages {
			raw, err := os.ReadFile(filepath.Join(recordedDir, filepath.FromSlash(mm.Path)))
			if err != nil {
				t.Fatal(err)
			}
			msg := &gmproto.Message{}
			if err := proto.Unmarshal(raw, msg); err != nil {
				t.Fatal(err)
			}
			rc.Msgs = append(rc.Msgs, msg)
			if tm, ok := textFromMessage(msg); ok {
				tm.ChatID = rc.Chat.ID
				rc.Texts = append(rc.Texts, tm)
			}
		}
		out = append(out, rc)
	}
	return out
}

func caseNamed(t *testing.T, cases []recordedCase, name string) recordedCase {
	t.Helper()
	for _, c := range cases {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("the recording has no case %q", name)
	return recordedCase{}
}

// newest is the time of a case's newest mapped message.
func (c recordedCase) newest() time.Time {
	var n time.Time
	for _, m := range c.Texts {
		if m.At.After(n) {
			n = m.At
		}
	}
	return n
}

// fakePhone is a Phone over made chats and their messages.
type fakePhone struct {
	mu          sync.Mutex
	chats       []Chat
	msgs        map[string][]TextMsg
	events      chan PhoneEvent
	session     []byte
	read        []string // chat ids whose messages were asked for
	listed      int
	takeBacks   int
	probeErr    error
	chatsErr    error
	chatsDelay  time.Duration
	failReads   map[string]int // a chat's next reads that fail with an error that is not "the phone did not answer"
	silentReads map[string]int // a chat's next reads the phone does not answer
	readTimes   map[string][]time.Time
	closed      bool

	sent   []SendJob                             // every text the bridge asked the phone to send, in order
	sendFn func(job SendJob) (SendResult, error) // what the phone answers a send; nil is a phone that takes it
	sendMu sync.Mutex

	// files the phone holds, by media id: downloads are read from it; downloadErr is what a download of that media id answers instead.
	files        map[string][]byte
	downloadErr  map[string]error
	downloaded   []string      // every media id the bridge asked for, in order
	downloadGate chan struct{} // when set, a download waits until it is closed

	// read marks: every chat the bridge asked the phone to mark read, in order, and what the phone answers (nil is a phone that took it).
	marked []markCall
	markFn func(chat Chat, upTo string) (bool, error) // nil is a phone that took the mark
	markMu sync.Mutex
}

type markCall struct{ ChatID, UpTo string }

func newFakePhone(cases []recordedCase) *fakePhone {
	p := &fakePhone{msgs: map[string][]TextMsg{}, failReads: map[string]int{}, silentReads: map[string]int{}, readTimes: map[string][]time.Time{}, events: make(chan PhoneEvent, 1000), session: fakeSessionJSON()}
	for _, c := range cases {
		p.chats = append(p.chats, c.Chat)
		p.msgs[c.Chat.ID] = append([]TextMsg(nil), c.Texts...)
	}
	return p
}

func (p *fakePhone) add(chat Chat, msgs []TextMsg) {
	p.mu.Lock()
	p.chats = append(p.chats, chat)
	p.msgs[chat.ID] = msgs
	p.mu.Unlock()
}

func (p *fakePhone) Chats(_ context.Context, since time.Time) ([]Chat, error) {
	p.mu.Lock()
	delay := p.chatsDelay
	p.mu.Unlock()
	time.Sleep(delay) // a phone that takes a moment to list, so a catch-up is seen while it runs
	p.mu.Lock()
	defer p.mu.Unlock()
	p.listed++
	if p.chatsErr != nil {
		return nil, p.chatsErr
	}
	var out []Chat
	for _, c := range p.chats {
		if since.IsZero() || !c.Last.Before(since) {
			out = append(out, c)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Last.After(out[j].Last) })
	return out, nil
}

func (p *fakePhone) Messages(_ context.Context, chat Chat, since time.Time) ([]TextMsg, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.read = append(p.read, chat.ID)
	p.readTimes[chat.ID] = append(p.readTimes[chat.ID], time.Now())
	if p.silentReads[chat.ID] > 0 {
		p.silentReads[chat.ID]--
		return nil, errPhoneSilent
	}
	if p.failReads[chat.ID] > 0 {
		p.failReads[chat.ID]--
		return nil, errors.New("reading the conversation failed (HTTP 503)")
	}
	var out []TextMsg
	for _, m := range p.msgs[chat.ID] {
		if !m.At.Before(since) {
			out = append(out, m)
		}
	}
	return out, nil
}

func (p *fakePhone) Send(_ context.Context, job SendJob) (SendResult, error) {
	p.sendMu.Lock()
	p.sent = append(p.sent, job)
	fn := p.sendFn
	p.sendMu.Unlock()
	if fn != nil {
		return fn(job)
	}
	return SendResult{}, nil
}

func (p *fakePhone) MarkChatRead(_ context.Context, chat Chat, upTo string) (bool, error) {
	p.markMu.Lock()
	p.marked = append(p.marked, markCall{chat.ID, upTo})
	fn := p.markFn
	p.markMu.Unlock()
	if fn != nil {
		return fn(chat, upTo)
	}
	return true, nil
}

// marks are the read marks the bridge asked the phone to make, in order.
func (p *fakePhone) marks() []markCall {
	p.markMu.Lock()
	defer p.markMu.Unlock()
	return append([]markCall(nil), p.marked...)
}

func (p *fakePhone) Download(ctx context.Context, ref FileRef, max int64) ([]byte, error) {
	p.mu.Lock()
	gate := p.downloadGate
	p.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.downloaded = append(p.downloaded, ref.MediaID)
	if err := p.downloadErr[ref.MediaID]; err != nil {
		return nil, err
	}
	data, ok := p.files[ref.MediaID]
	if !ok {
		return nil, errFileGone
	}
	if int64(len(data)) > max {
		return nil, errFileTooLarge
	}
	return append([]byte(nil), data...), nil
}

// putFile gives the phone a file under a media id.
func (p *fakePhone) putFile(mediaID string, data []byte) {
	p.mu.Lock()
	if p.files == nil {
		p.files = map[string][]byte{}
	}
	p.files[mediaID] = data
	p.mu.Unlock()
}

func (p *fakePhone) downloads() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.downloaded...)
}

func (p *fakePhone) sends() []SendJob {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	return append([]SendJob(nil), p.sent...)
}

func (p *fakePhone) Events() <-chan PhoneEvent { return p.events }
func (p *fakePhone) Probe(context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.probeErr
}
func (p *fakePhone) TakeBackSession(context.Context) error {
	p.mu.Lock()
	p.takeBacks++
	p.mu.Unlock()
	return nil
}
func (p *fakePhone) Session() ([]byte, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]byte(nil), p.session...), nil
}
func (p *fakePhone) Close() {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
}

func (p *fakePhone) setSession(s []byte) {
	p.mu.Lock()
	p.session = s
	p.mu.Unlock()
}

func (p *fakePhone) readChats() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.read...)
}

func (p *fakePhone) send(ev PhoneEvent) { p.events <- ev }

type fakePhoneGateway struct {
	phone   *fakePhone
	openErr error
	opened  [][]byte
}

func (g *fakePhoneGateway) OpenPhone(_ context.Context, session []byte) (Phone, error) {
	g.opened = append(g.opened, session)
	if g.openErr != nil {
		return nil, g.openErr
	}
	return g.phone, nil
}

// ---- the space ----

// request is one call the bridge made, as the bytes the door adapter sends (json.Marshal of the request).
type request struct {
	Call string
	Body []byte
}

// fakeSpace is the space's door: it keeps what it is pushed (a message stored once by its key), and
// every request it got as bytes, so a test can look for anything that should never have arrived.
type fakeSpace struct {
	mu       sync.Mutex
	requests []request
	stored   map[string]wireMessage
	leftOut  []string
	newest   map[string]wireNewest
	owed     []wireOwed
	pushes   []wirePush
	events   []wireEvents
	works    []wireWorkRequest
	statuses []wireStatus
	outcomes []wireOutcome

	pushErrs        []error                  // returned by the next pushes, one each
	workErrs        []error                  // returned by the next work calls, one each
	outcomeErrs     []error                  // returned by the next outcomes calls, one each
	eventErrs       []error                  // returned by the next events calls, one each
	offerEverything bool                     // a space that offers read marks to a bridge that did not ask for them (to prove the bridge ignores them)
	refuse          func(m wireMessage) bool // a push holding any such message is refused (422)
	groupsRefused   bool                     // a space from before groups: it stores no text of a group and counts them in its answer
	answerOut       []string                 // chat ids a push answers as left out
	newestDelay     time.Duration            // how long a work request that asks for the newest held takes to answer
	hook            func(call string, v any) // called after each call, without the lock

	// files: the files the space was brought (by chat and message id), what it answers a media call with, the picture it gives a send, and the chats it asks to be read again.
	media        map[string][]byte
	mediaErrs    []error // returned by the next media calls, one each
	mediaCalls   int
	mediaRead    []string
	picture      []byte
	pictureType  string
	pictureErr   error
	pictureCalls []string // the message ids a picture was asked for
}

func newFakeSpace() *fakeSpace {
	return &fakeSpace{stored: map[string]wireMessage{}, newest: map[string]wireNewest{}}
}

func (s *fakeSpace) record(call string, v any) {
	raw, _ := json.Marshal(v)
	s.requests = append(s.requests, request{call, raw})
}

func (s *fakeSpace) Push(_ context.Context, p wirePush) (pushResult, error) {
	s.mu.Lock()
	s.record("push", p)
	if len(s.pushErrs) > 0 {
		err := s.pushErrs[0]
		s.pushErrs = s.pushErrs[1:]
		s.mu.Unlock()
		return pushResult{}, err
	}
	if s.refuse != nil {
		for _, m := range p.Messages {
			if s.refuse(m) {
				s.mu.Unlock()
				return pushResult{}, &SpaceError{Call: "push", Status: 422, Detail: "messages[0].text: refused for the test"}
			}
		}
	}
	s.pushes = append(s.pushes, p)
	// a chat the push marks as read again for its files is not asked for again
	for _, id := range p.MediaRead {
		var rest []string
		for _, c := range s.mediaRead {
			if c != id {
				rest = append(rest, c)
			}
		}
		s.mediaRead = rest
	}
	res := pushResult{LeftOutChats: append([]string{}, s.answerOut...)}
	kindOf := map[string]string{}
	for _, c := range p.Chats {
		kindOf[c.ID] = c.Kind
	}
	for _, m := range p.Messages {
		if s.groupsRefused && kindOf[m.ChatID] == kindGroup {
			res.Groups++
			continue
		}
		key := m.ChatID + ":" + m.ID
		if _, held := s.stored[key]; held {
			res.Repeated++
			continue
		}
		s.stored[key] = m
		res.Stored++
		// the space's own mark: the newest message it holds of the chat moves forward with every push
		if at, err := time.Parse(time.RFC3339Nano, m.At); err == nil {
			if cur, ok := s.newest[m.ChatID]; !ok || at.After(mustTime(cur.At)) {
				s.newest[m.ChatID] = wireNewest{ID: m.ID, At: m.At}
			}
		}
	}
	hook := s.hook
	s.mu.Unlock()
	if hook != nil {
		hook("push", p)
	}
	return res, nil
}

func mustTime(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}

func (s *fakeSpace) Work(_ context.Context, r wireWorkRequest) (wireWork, error) {
	if r.Newest {
		s.mu.Lock()
		delay := s.newestDelay
		s.mu.Unlock()
		time.Sleep(delay) // the snapshot is taken after this: pushes made meanwhile are in it
	}
	s.mu.Lock()
	s.record("work", r)
	if len(s.workErrs) > 0 {
		err := s.workErrs[0]
		s.workErrs = s.workErrs[1:]
		s.mu.Unlock()
		return wireWork{}, err
	}
	s.works = append(s.works, r)
	w := wireWork{LeftOut: append([]string{}, s.leftOut...), Owed: append([]wireOwed{}, s.owed...)}
	if !r.Reads && !s.offerEverything {
		// a space gives no read mark to a bridge that does not say it makes them
		var kept []wireOwed
		for _, o := range w.Owed {
			if o.Kind != "read" {
				kept = append(kept, o)
			}
		}
		w.Owed = append([]wireOwed{}, kept...)
	}
	if r.Media {
		w.MediaRead = append([]string{}, s.mediaRead...)
	} else {
		// a space gives no file work to a bridge that does not say it copies files
		var kept []wireOwed
		for _, o := range w.Owed {
			if o.Kind != "media" {
				kept = append(kept, o)
			}
		}
		w.Owed = append([]wireOwed{}, kept...)
	}
	if r.Newest {
		w.Newest = map[string]wireNewest{}
		for k, v := range s.newest {
			w.Newest[k] = v
		}
	}
	s.mu.Unlock()
	return w, nil
}

func (s *fakeSpace) Outcomes(_ context.Context, o wireOutcomes) (outcomesResult, error) {
	s.mu.Lock()
	s.record("outcomes", o)
	if len(s.outcomeErrs) > 0 {
		err := s.outcomeErrs[0]
		s.outcomeErrs = s.outcomeErrs[1:]
		s.mu.Unlock()
		return outcomesResult{}, err
	}
	s.outcomes = append(s.outcomes, o.Outcomes...)
	var settled []string
	for _, oc := range o.Outcomes {
		switch oc.Kind {
		case "send":
			settled = append(settled, "s:"+oc.MessageID)
		case "media":
			settled = append(settled, "m:"+oc.ChatID+":"+oc.ID)
		case "read":
			settled = append(settled, "r:"+oc.ChatID+":"+oc.UpTo)
		default:
			settled = append(settled, "f:"+oc.ChatID)
		}
	}
	var left []wireOwed
	for _, ow := range s.owed {
		keep := true
		for _, id := range settled {
			if (ow.Kind == "send" && id == "s:"+ow.MessageID) || (ow.Kind == "media" && id == "m:"+ow.ChatID+":"+ow.ID) || (ow.Kind == "read" && id == "r:"+ow.ChatID+":"+ow.UpTo) || (ow.Kind == "fill" && id == "f:"+ow.ChatID) {
				keep = false
			}
		}
		if keep {
			left = append(left, ow)
		}
	}
	s.owed = left
	s.mu.Unlock()
	return outcomesResult{Settled: len(settled)}, nil
}

// Events keeps the read marks the bridge says the phone shows, as the real space's `events` call takes them.
func (s *fakeSpace) Events(_ context.Context, e wireEvents) (eventsResult, error) {
	s.mu.Lock()
	s.record("events", e)
	if len(s.eventErrs) > 0 {
		err := s.eventErrs[0]
		s.eventErrs = s.eventErrs[1:]
		s.mu.Unlock()
		return eventsResult{}, err
	}
	s.events = append(s.events, e)
	s.mu.Unlock()
	return eventsResult{Read: len(e.Reads)}, nil
}

// readsTold are the phone's read marks the bridge told the space, in order.
func (s *fakeSpace) readsTold() []wireRead {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []wireRead
	for _, e := range s.events {
		out = append(out, e.Reads...)
	}
	return out
}

// readOutcomes are the outcomes of read marks the bridge has reported, in order.
func (s *fakeSpace) readOutcomes() []wireOutcome {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []wireOutcome
	for _, o := range s.outcomes {
		if o.Kind == "read" {
			out = append(out, o)
		}
	}
	return out
}

// sendOutcomes are the outcomes of sends the bridge has reported, in order (the lock is held by the caller).
func (s *fakeSpace) sendOutcomes() []wireOutcome {
	var out []wireOutcome
	for _, o := range s.outcomes {
		if o.Kind == "send" {
			out = append(out, o)
		}
	}
	return out
}

// Media keeps one file a bridge brings, and settles what was owed of it (as the real space does when the bytes are kept).
func (s *fakeSpace) Media(_ context.Context, chatID, id string, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.mediaCalls++
	if len(s.mediaErrs) > 0 {
		err := s.mediaErrs[0]
		s.mediaErrs = s.mediaErrs[1:]
		return err
	}
	if s.media == nil {
		s.media = map[string][]byte{}
	}
	s.media[chatID+":"+id] = append([]byte(nil), data...)
	var left []wireOwed
	for _, ow := range s.owed {
		if ow.Kind == "media" && ow.ChatID == chatID && ow.ID == id {
			continue
		}
		left = append(left, ow)
	}
	s.owed = left
	return nil
}

func (s *fakeSpace) keptFile(chatID, id string) ([]byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.media[chatID+":"+id]
	return b, ok
}

// Picture gives the picture of a send, once the test has set one.
func (s *fakeSpace) Picture(_ context.Context, messageID, key string, _ int) ([]byte, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pictureCalls = append(s.pictureCalls, messageID)
	if s.pictureErr != nil {
		return nil, "", s.pictureErr
	}
	return append([]byte(nil), s.picture...), s.pictureType, nil
}

func (s *fakeSpace) Status(_ context.Context, st wireStatus) error {
	s.mu.Lock()
	s.record("status", st)
	s.statuses = append(s.statuses, st)
	s.mu.Unlock()
	return nil
}

func (s *fakeSpace) setLeftOut(ids ...string) {
	s.mu.Lock()
	s.leftOut = ids
	s.mu.Unlock()
}

func (s *fakeSpace) setNewest(id string, at time.Time, msgID string) {
	s.mu.Lock()
	s.newest[id] = wireNewest{ID: msgID, At: isoTime(at)}
	s.mu.Unlock()
}

// setGroupsRefused says whether the space is one from before groups (true) or one that carries them (false), as it is once the space is applied.
func (s *fakeSpace) setGroupsRefused(v bool) {
	s.mu.Lock()
	s.groupsRefused = v
	s.mu.Unlock()
}

func (s *fakeSpace) storedCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.stored)
}

func (s *fakeSpace) storedIn(chatID string) []wireMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []wireMessage
	for _, m := range s.stored {
		if m.ChatID == chatID {
			out = append(out, m)
		}
	}
	return out
}

func (s *fakeSpace) allBytes() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b bytes.Buffer
	for _, r := range s.requests {
		b.Write(r.Body)
		b.WriteByte('\n')
	}
	return b.Bytes()
}

func (s *fakeSpace) pushed() []wirePush {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]wirePush(nil), s.pushes...)
}

func (s *fakeSpace) lastStatus() (wireStatus, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.statuses) == 0 {
		return wireStatus{}, false
	}
	return s.statuses[len(s.statuses)-1], true
}

func (s *fakeSpace) statesSeen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, st := range s.statuses {
		out = append(out, st.State)
	}
	return out
}

// ---- the session store ----

type memSessions struct {
	mu    sync.Mutex
	held  []byte
	saves [][]byte
	marks bridgeMarks
	err   error
}

func (m *memSessions) Load(seed []byte) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.held) > 0 {
		return m.held, nil
	}
	if len(seed) == 0 {
		return nil, errNoSession
	}
	return seed, nil
}

func (m *memSessions) Save(s []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return m.err
	}
	m.saves = append(m.saves, append([]byte(nil), s...))
	m.held = append([]byte(nil), s...)
	return nil
}

func (m *memSessions) LoadMarks() (bridgeMarks, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.marks, nil
}

func (m *memSessions) SaveMarks(k bridgeMarks) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.marks = k
	return nil
}

func (m *memSessions) saved() [][]byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([][]byte(nil), m.saves...)
}

// ---- running the bridge ----

// testConfig is the bridge's timing, made small, with a clock that starts an hour after the newest
// recorded message and then moves with real time.
func testConfig(cases []recordedCase) bridgeConfig {
	var newest time.Time
	for _, c := range cases {
		if n := c.newest(); n.After(newest) {
			newest = n
		}
	}
	base := newest.Add(time.Hour)
	start := time.Now()
	cfg := defaultBridgeConfig("phone-1")
	cfg.WorkEvery = 10 * time.Millisecond
	cfg.ProbeEvery = 20 * time.Millisecond
	cfg.Silence = 30 * time.Second
	cfg.SaveEvery = 20 * time.Millisecond
	cfg.ReadyWait = 200 * time.Millisecond
	cfg.TakeBackAfter = 20 * time.Millisecond
	cfg.TakeBackGap = 0
	cfg.SyncRetry = 20 * time.Millisecond
	cfg.SyncRetryMax = 160 * time.Millisecond
	cfg.RetryMin = 5 * time.Millisecond
	cfg.RetryMax = 20 * time.Millisecond
	cfg.SignedOutTry = 300 * time.Millisecond
	cfg.ReportRetry = 50 * time.Millisecond
	cfg.Push = testPushConfig()
	cfg.Now = func() time.Time { return base.Add(time.Since(start)) }
	return cfg
}

type harness struct {
	t      *testing.T
	cases  []recordedCase
	phone  *fakePhone
	space  *fakeSpace
	store  *memSessions
	out    testOut
	cfg    bridgeConfig
	gw     *fakePhoneGateway
	cancel context.CancelFunc
	code   chan int
	// dial is the held connection the bridge is given (nil: none, and the bridge asks every few seconds as it always did).
	dial pushDialer
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	cases := loadRecorded(t)
	h := &harness{t: t, cases: cases, phone: newFakePhone(cases), space: newFakeSpace(), store: &memSessions{}, out: newTestOut(), cfg: testConfig(cases)}
	h.gw = &fakePhoneGateway{phone: h.phone}
	return h
}

// start runs the bridge in the background; stop ends it and returns its exit code.
func (h *harness) start() {
	h.t.Helper()
	h.startWith(h.store)
}

// startWith is start on a store of the test's own (a volume that outlives a restart).
func (h *harness) startWith(store stateStore) {
	h.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	h.code = make(chan int, 1)
	h.phone.send(PhoneEvent{Kind: EvActive})
	go func() {
		h.code <- runBridge(ctx, bridgeDeps{Out: h.out.Out, Gateway: h.gw, Space: h.space, Store: store, Seed: fakeSessionJSON(), Cfg: h.cfg, Push: h.dial})
	}()
}

func (h *harness) stop() int {
	h.t.Helper()
	h.cancel()
	select {
	case c := <-h.code:
		return c
	case <-time.After(10 * time.Second):
		h.t.Fatal("the bridge did not stop")
		return -1
	}
}

// waitExit waits for the bridge to end by itself.
func (h *harness) waitExit() int {
	h.t.Helper()
	select {
	case c := <-h.code:
		h.cancel()
		return c
	case <-time.After(10 * time.Second):
		h.cancel()
		h.t.Fatal("the bridge did not end")
		return -1
	}
}

// eventually waits until the condition holds.
func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// settled waits until the bridge has said it is live.
func (h *harness) live() {
	h.t.Helper()
	eventually(h.t, "the bridge to be live", func() bool {
		st, ok := h.space.lastStatus()
		return ok && st.State == stateLive
	})
}

// expectedText is what a recorded message says, read straight from the library's object.
func expectedText(m *gmproto.Message) string {
	var b strings.Builder
	for _, p := range m.GetMessageInfo() {
		if c, ok := p.GetData().(*gmproto.MessageInfo_MessageContent); ok {
			b.WriteString(c.MessageContent.GetContent())
		}
	}
	return b.String()
}

func joinKinds(chats []wireChat) string {
	var kinds []string
	for _, c := range chats {
		kinds = append(kinds, c.Kind)
	}
	sort.Strings(kinds)
	return strings.Join(kinds, ",")
}

var errTransient = &SpaceError{Call: "push", Cause: errors.New("network error")}

func errorf(format string, a ...any) error { return fmt.Errorf(format, a...) }
