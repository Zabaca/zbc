package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The held connection to the space (push.go): what it decides without a network. The bridge holds one socket to its door; the space sends it one frame, "ask now", when it has stored work for it, and the bridge then
// makes its ordinary work request. Here the socket is a fake that a test drives (frames in, pings out, a drop, a connection that never opens), the timings are made small, and what is held is when the bridge is told to
// ask: on a nudge, at once on every connection, once a "minute" while it is up, every "few seconds" while it is down, a pause after an answer that held work; that a nudge is never lost to a bridge that was busy;
// the reconnect backoff; that a dead line is found by its ping; and that stopping closes the socket. The real socket through the space's door is the hand test.

// fakeConn is one open socket: frames the "space" sends come in on `in`, what the bridge sends is kept.
type fakeConn struct {
	in     chan string
	done   chan struct{}
	once   sync.Once
	mu     sync.Mutex
	sent   []string
	code   int
	answer bool // a space that answers a ping with its pong, as the live object does
}

func newFakeConn() *fakeConn {
	return &fakeConn{in: make(chan string, 16), done: make(chan struct{}), answer: true}
}

func (c *fakeConn) Read() (string, error) {
	select {
	case s := <-c.in:
		return s, nil
	case <-c.done:
		return "", io.EOF
	}
}

func (c *fakeConn) Send(text string) error {
	c.mu.Lock()
	c.sent = append(c.sent, text)
	answer := c.answer
	c.mu.Unlock()
	if answer && text == "ping" {
		select {
		case c.in <- "pong":
		default:
		}
	}
	return nil
}

func (c *fakeConn) Close(code int, _ string) {
	c.once.Do(func() {
		c.mu.Lock()
		c.code = code
		c.mu.Unlock()
		close(c.done)
	})
}

func (c *fakeConn) says(frame string) { c.in <- frame }
func (c *fakeConn) drops()            { c.Close(1006, "") }
func (c *fakeConn) isClosed() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}
func (c *fakeConn) pings() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, s := range c.sent {
		if s == "ping" {
			n++
		}
	}
	return n
}
func (c *fakeConn) closedWith() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.code
}

// fakeDialer opens what a test scripts: each dial is answered by `plan`, and every attempt's time is kept.
type fakeDialer struct {
	mu    sync.Mutex
	times []time.Time
	conns []*fakeConn
	plan  func(n int) (pushConn, error) // n is 1 for the first attempt
}

func (d *fakeDialer) dial(ctx context.Context) (pushConn, error) {
	d.mu.Lock()
	d.times = append(d.times, time.Now())
	n := len(d.times)
	plan := d.plan
	d.mu.Unlock()
	c, err := plan(n)
	if fc, ok := c.(*fakeConn); ok && err == nil {
		d.mu.Lock()
		d.conns = append(d.conns, fc)
		d.mu.Unlock()
	}
	return c, err
}

func (d *fakeDialer) attempts() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.times)
}

func (d *fakeDialer) conn(i int) *fakeConn {
	d.mu.Lock()
	defer d.mu.Unlock()
	if i >= len(d.conns) {
		return nil
	}
	return d.conns[i]
}

// alwaysOpens is a plan that opens a new fake connection each time.
func alwaysOpens(int) (pushConn, error) { return newFakeConn(), nil }

func testPushConfig() pushConfig {
	return pushConfig{
		Net:        400 * time.Millisecond,
		Poll:       30 * time.Millisecond,
		Ping:       80 * time.Millisecond,
		PongWithin: 40 * time.Millisecond,
		Connect:    100 * time.Millisecond,
		BackoffMin: 10 * time.Millisecond,
		BackoffMax: 40 * time.Millisecond,
		Steady:     60 * time.Millisecond,
	}
}

// held starts a pusher over a plan and returns it with the context that stops it.
func held(t *testing.T, plan func(int) (pushConn, error), tweak func(*pushConfig)) (*pusher, *fakeDialer, context.CancelFunc, *testOut) {
	t.Helper()
	cfg := testPushConfig()
	if tweak != nil {
		tweak(&cfg)
	}
	d := &fakeDialer{plan: plan}
	out := newTestOut()
	p := newPusher(cfg, d.dial, out.Out)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		p.run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("the pusher did not stop")
		}
	})
	return p, d, cancel, &out
}

type answer struct {
	reason askReason
	ok     bool
	after  time.Duration
}

// asking runs `next` in the background and reports its answer.
func asking(p *pusher, ctx context.Context, more bool) <-chan answer {
	ch := make(chan answer, 1)
	start := time.Now()
	go func() {
		r, ok := p.next(ctx, more)
		ch <- answer{r, ok, time.Since(start)}
	}()
	return ch
}

func within(t *testing.T, ch <-chan answer, d time.Duration, what string) answer {
	t.Helper()
	select {
	case a := <-ch:
		return a
	case <-time.After(d):
		t.Fatalf("no answer within %s: %s", d, what)
		return answer{}
	}
}

func silent(t *testing.T, ch <-chan answer, d time.Duration, what string) {
	t.Helper()
	select {
	case a := <-ch:
		t.Fatalf("answered %q too soon: %s", a.reason, what)
	case <-time.After(d):
	}
}

func up(t *testing.T, p *pusher) {
	t.Helper()
	eventually(t, "the connection to be up", p.isUp)
}

func TestWithNoConnectionTheBridgeAsksEveryFewSecondsAsItAlwaysDid(t *testing.T) {
	p, _, _, _ := held(t, func(int) (pushConn, error) { return nil, errors.New("refused") }, nil)
	ctx := context.Background()
	a := within(t, asking(p, ctx, false), time.Second, "a bridge with no connection")
	if a.reason != askPoll || !a.ok {
		t.Fatalf("asked because of %q", a.reason)
	}
	if a.after < 25*time.Millisecond {
		t.Errorf("asked after %s, before its few seconds", a.after)
	}
	if p.isUp() {
		t.Error("it says the connection is up")
	}
}

func TestTheMomentAConnectionIsMadeItAsksOnceAndThenWaitsForANudgeAskingOnItsOwnOnceAMinute(t *testing.T) {
	p, _, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	first := within(t, asking(p, ctx, false), time.Second, "the first ask after connecting")
	if first.reason != askReconnect {
		t.Fatalf("the first ask was %q", first.reason)
	}
	up(t, p)
	next := within(t, asking(p, ctx, false), 2*time.Second, "the minute's net")
	if next.reason != askNet {
		t.Fatalf("the next ask was %q", next.reason)
	}
	if next.after < 350*time.Millisecond {
		t.Errorf("it asked after %s, long before its minute", next.after)
	}
}

func TestANudgeEndsTheWaitAtOnce(t *testing.T) {
	p, d, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	ch := asking(p, ctx, false)
	silent(t, ch, 100*time.Millisecond, "nothing was said")
	d.conn(0).says(`{"t":"nudge"}`)
	a := within(t, ch, time.Second, "a nudge")
	if a.reason != askNudge {
		t.Fatalf("asked because of %q", a.reason)
	}
}

func TestANudgeThatComesWhileTheBridgeIsBusyIsKeptAndSeveralMakeOne(t *testing.T) {
	p, d, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	for i := 0; i < 3; i++ {
		d.conn(0).says(`{"t":"nudge"}`)
	}
	time.Sleep(50 * time.Millisecond) // the bridge is busy with an ask meanwhile
	if a := within(t, asking(p, ctx, false), time.Second, "the kept nudge"); a.reason != askNudge {
		t.Fatalf("asked because of %q", a.reason)
	}
	silent(t, asking(p, ctx, false), 100*time.Millisecond, "three nudges were one")
}

func TestAfterAnAnswerThatHeldWorkItAsksAgainAtTheOldPaceAndANudgeCutsThatShort(t *testing.T) {
	p, d, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	a := within(t, asking(p, ctx, true), time.Second, "more")
	if a.reason != askMore || a.after < 25*time.Millisecond || a.after > 300*time.Millisecond {
		t.Fatalf("asked because of %q after %s", a.reason, a.after)
	}
	ch := asking(p, ctx, true)
	d.conn(0).says(`{"t":"nudge"}`)
	if got := within(t, ch, time.Second, "a nudge during more"); got.reason != askNudge {
		t.Fatalf("asked because of %q", got.reason)
	}
}

func TestFramesThatAreNotANudgeAreIgnored(t *testing.T) {
	p, d, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	ch := asking(p, ctx, false)
	for _, f := range []string{"pong", "{not json", `{"t":"something-else"}`, "null", "42", `"nudge"`, ""} {
		d.conn(0).says(f)
	}
	silent(t, ch, 150*time.Millisecond, "only frames that are not a nudge came")
}

func TestWhenTheConnectionDropsDuringAWaitTheWaitBecomesTheFewSecondsOfABridgeWithNone(t *testing.T) {
	// the first connection holds, the next ones are refused
	p, d, _, _ := held(t, func(n int) (pushConn, error) {
		if n == 1 {
			return newFakeConn(), nil
		}
		return nil, errors.New("down")
	}, func(c *pushConfig) { c.BackoffMin, c.BackoffMax = time.Hour, time.Hour })
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	ch := asking(p, ctx, false)
	time.Sleep(60 * time.Millisecond)
	d.conn(0).drops()
	a := within(t, ch, time.Second, "the wait after a drop")
	if a.reason != askPoll {
		t.Fatalf("asked because of %q", a.reason)
	}
	if p.isUp() {
		t.Error("it still says the connection is up")
	}
}

func TestAfterADropItConnectsAgainAndAsksAtOnce(t *testing.T) {
	p, d, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	time.Sleep(80 * time.Millisecond) // a connection that held
	d.conn(0).drops()
	eventually(t, "the second connection", func() bool { return d.conn(1) != nil })
	if a := within(t, asking(p, ctx, false), time.Second, "reconnect"); a.reason != askReconnect {
		t.Fatalf("asked because of %q", a.reason)
	}
}

func TestEachAttemptThatFailsWaitsTwiceAsLongUpToTheCap(t *testing.T) {
	_, d, _, _ := held(t, func(int) (pushConn, error) { return nil, errors.New("down") }, func(c *pushConfig) {
		c.BackoffMin, c.BackoffMax = 20*time.Millisecond, 80*time.Millisecond
	})
	eventually(t, "seven attempts", func() bool { return d.attempts() >= 7 })
	d.mu.Lock()
	times := append([]time.Time(nil), d.times...)
	d.mu.Unlock()
	gap := func(i int) time.Duration { return times[i+1].Sub(times[i]) }
	want := []time.Duration{20, 40, 80, 80, 80}
	for i, w := range want {
		w *= time.Millisecond
		if gap(i) < w-2*time.Millisecond {
			t.Errorf("wait %d was %s, wanted at least %s", i, gap(i), w)
		}
		if gap(i) > w+150*time.Millisecond {
			t.Errorf("wait %d was %s, wanted about %s", i, gap(i), w)
		}
	}
}

func TestAConnectionThatHeldStartsTheCountAgainAndOneThatDroppedAtOnceDoesNot(t *testing.T) {
	_, d, _, _ := held(t, alwaysOpens, func(c *pushConfig) {
		c.BackoffMin, c.BackoffMax = 60*time.Millisecond, 400*time.Millisecond
		c.Steady = 150 * time.Millisecond
		c.Ping, c.PongWithin = time.Hour, time.Minute
	})
	eventually(t, "the first connection", func() bool { return d.conn(0) != nil })
	d.conn(0).drops() // dropped at once: the next wait is the first (60ms), the one after twice that
	eventually(t, "the second connection", func() bool { return d.conn(1) != nil })
	d.conn(1).drops()
	eventually(t, "the third connection", func() bool { return d.conn(2) != nil })
	d.mu.Lock()
	t1, t2, t3 := d.times[0], d.times[1], d.times[2]
	d.mu.Unlock()
	if t2.Sub(t1) < 55*time.Millisecond {
		t.Errorf("the first wait was %s", t2.Sub(t1))
	}
	if t3.Sub(t2) < 115*time.Millisecond {
		t.Errorf("the second wait was %s, and a connection that dropped at once must not start the count again", t3.Sub(t2))
	}
	// one that held longer than Steady starts it again
	time.Sleep(200 * time.Millisecond)
	d.conn(2).drops()
	eventually(t, "the fourth connection", func() bool { return d.conn(3) != nil })
	d.mu.Lock()
	t4 := d.times[3]
	d.mu.Unlock()
	if gap := t4.Sub(t3); gap > 300*time.Millisecond {
		t.Errorf("after a connection that held, the wait was %s, wanted the first", gap-200*time.Millisecond)
	}
}

func TestAnAttemptTheNetworkNeverAnswersIsGivenUpOnAndTriedAgain(t *testing.T) {
	var blocked atomic.Int32
	// a dialer that blocks until its context ends is let go by the connect limit
	_, _, _, _ = held(t, func(int) (pushConn, error) { return nil, errors.New("unused") }, nil)
	out := newTestOut()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := newPusher(testPushConfig(), func(c context.Context) (pushConn, error) {
		blocked.Add(1)
		<-c.Done()
		return nil, c.Err()
	}, out.Out)
	go p.run(ctx)
	eventually(t, "a second attempt after the first was cut off", func() bool { return blocked.Load() >= 2 })
}

func TestALineThatHasDiedIsFoundByItsPingAndMadeAgain(t *testing.T) {
	p, d, _, _ := held(t, func(n int) (pushConn, error) {
		c := newFakeConn()
		c.answer = n != 1 // the first space never answers a ping
		return c, nil
	}, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	eventually(t, "the silent line to be closed and made again", func() bool { return d.conn(1) != nil })
	if d.conn(0).pings() < 1 {
		t.Error("it never pinged")
	}
	if !d.conn(0).isClosed() {
		t.Error("the silent line was left open")
	}
	// the one that answers is kept
	time.Sleep(300 * time.Millisecond)
	if d.conn(1).isClosed() {
		t.Error("a line that answers was closed")
	}
	if d.conn(1).pings() < 2 {
		t.Errorf("it pinged the live line %d times", d.conn(1).pings())
	}
}

func TestAnyFrameHeardCountsAsTheLineBeingAliveNotOnlyThePong(t *testing.T) {
	p, d, _, _ := held(t, func(int) (pushConn, error) {
		c := newFakeConn()
		c.answer = false
		return c, nil
	}, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	deadline := time.Now().Add(400 * time.Millisecond)
	for time.Now().Before(deadline) {
		d.conn(0).says(`{"t":"other"}`) // the line talks, though it never says pong
		time.Sleep(20 * time.Millisecond)
	}
	if d.conn(0).isClosed() {
		t.Error("a line that was talking was closed")
	}
}

func TestStoppingClosesTheSocketAndNothingConnectsAgain(t *testing.T) {
	p, d, cancel, _ := held(t, alwaysOpens, nil)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	ch := make(chan bool, 1)
	go func() { _, ok := p.next(ctx, false); ch <- ok }()
	time.Sleep(20 * time.Millisecond)
	cancel()
	stop()
	select {
	case ok := <-ch:
		if ok {
			t.Error("a wait in progress answered instead of ending")
		}
	case <-time.After(time.Second):
		t.Fatal("the wait did not end")
	}
	eventually(t, "the socket to be closed", func() bool { return d.conn(0).isClosed() })
	if c := d.conn(0).closedWith(); c != 1000 {
		t.Errorf("closed with code %d, wanted the normal 1000", c)
	}
	time.Sleep(150 * time.Millisecond)
	if d.attempts() != 1 {
		t.Errorf("%d connections were made", d.attempts())
	}
}

func TestTheLogSaysWhenTheConnectionIsMadeAndLostAndNeverTheAddressOrTheToken(t *testing.T) {
	p, d, _, out := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	time.Sleep(80 * time.Millisecond)
	d.conn(0).drops()
	eventually(t, "the second connection", func() bool { return d.conn(1) != nil })
	log := out.all()
	if !strings.Contains(log, "connected to the space") || !strings.Contains(log, "connection to the space is down") {
		t.Errorf("the log does not say what happened:\n%s", log)
	}
}

func TestAnOutcomeTheSpaceTookAsksAgainAtTheOldPaceOnceAndThenTheMinuteResumes(t *testing.T) {
	p, _, _, _ := held(t, alwaysOpens, nil)
	ctx := context.Background()
	within(t, asking(p, ctx, false), time.Second, "connect")
	up(t, p)
	ch := asking(p, ctx, false)
	silent(t, ch, 60*time.Millisecond, "nothing is owed and nothing was told")
	p.again() // an outcome was taken: what the space offers next may be waiting
	a := within(t, ch, time.Second, "the ask after a taken outcome")
	if a.reason != askMore {
		t.Fatalf("asked because of %q", a.reason)
	}
	silent(t, asking(p, ctx, false), 120*time.Millisecond, "one taken outcome is one ask, not a pace")
}
