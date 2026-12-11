package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// The bridge: it holds the paired phone, and carries every chat of it to the space except the ones
// the owner left out, and sends the texts the owner presses Send on in the space. It reads one-to-one
// chats and groups, and it sends: plain text into a one-to-one chat or to a number, each text
// offered by the space ONCE and made ONCE (nothing here repeats a send, however it ends), and nothing
// else goes to the phone but reads and the taking back of the web session.
//
// How a text travels:
//
//   - The left-out list is the space's. The bridge reads it before it reads or pushes anything, and
//     applies it in emit, the one place every path (the first fill, the catch-up, the live stream, a
//     Bring back) hands messages to the space port; the inbox refuses a left-out chat again.
//   - The first fill and a catch-up are one thing: the space says the newest message it holds per
//     chat, the phone's conversations are listed by last activity, and each chat newer than that is
//     read back to it. A chat the space holds nothing of is read back 30 days.
//   - Live texts are pushed as the phone tells them. A text the library replays from before the
//     connection is ignored: the catch-up reads it with the phone's own read state.
//   - The space down: a batch waits in memory and is tried again with a growing delay. Nothing is
//     written to disk. What the bridge still owes the space (one time, and chat ids) is kept on the
//     pod's volume (marks.go), so a restart reads it back and loses nothing.
//   - Only counts are logged, never a word, a name or an id of a chat.
//   - Pictures and voice notes: the space asks for the files of the messages it holds (an `owed` of kind `media`),
//     the bridge downloads each from the phone's store one at a time and brings it on the door's media call; a send may
//     carry one picture, fetched from the space on its picture call and put up to Google before the one request that sends
//     it. Both only where the work request's capability flags (`media`, `pictures`) say so; a space that does not know them
//     offers none of it. See media.go.
//   - Read marks both ways: the phone's own read state goes to the space as `events` read marks (it never comes back to the
//     phone), and the ONE mark the bridge makes on the phone is the one the space offers because the OWNER opened that chat in the
//     space (an `owed` of kind `read`), made only for what the owner saw. Only where the work request's `reads` flag says so
//     (TEXTS_READS=off turns all of it off). See reads.go.

// Exit codes. 78 is the one the pod's wrapper holds on (Google ended the sign-in); any other
// failure exits 1 and the pod starts it again.
const (
	exitStopped   = 0
	exitFailed    = 1
	exitSignedOut = 78
)

// stateStore is the pod's volume: the session (a secret) and, apart from it, the marks of what is
// still owed to the space (marks.go).
type stateStore interface {
	Load(seed []byte) ([]byte, error)
	Save(session []byte) error
	LoadMarks() (bridgeMarks, error)
	SaveMarks(bridgeMarks) error
}

type bridgeConfig struct {
	Account string
	// Sends says to the space that this bridge sends: only then is it offered a text to send.
	Sends bool
	// Media and Pictures are the capability flags for files (wire.ts, TextsWorkRequest): Media says this bridge copies files, so the space offers the files it wants and the chats to read
	// again for their files; Pictures says it sends one picture with a text, so a send that carries one is offered to it. Without them the space offers none of it.
	Media    bool
	Pictures bool
	// PictureStep is the most the fetch of a send's picture, and its upload to Google, are each given (wire.ts, TEXTS_PICTURE_STEP_TIMEOUT_MS).
	PictureStep time.Duration
	// Reads is the capability flag for read marks (wire.ts, TextsWorkRequest): it says this bridge marks a chat read on the phone when the owner opened it in the space, so the space
	// offers those marks, and it also turns on sending the phone's own read marks to the space. Off (TEXTS_READS=off), none of it happens: nothing is marked on the phone and no read mark is sent.
	Reads bool
	// ReadTimeout is the most one read mark (its chat's lookup included) is given; ReadRetry the wait before a mark the phone did not answer is tried again (the space offers it
	// every heartbeat, and drops it after two minutes: wire.ts, TEXTS_READ_OFFER_MS).
	ReadTimeout time.Duration
	ReadRetry   time.Duration
	// ReadMaxWait is the longest a read mark may wait, from the first time the bridge was offered it, before it is begun; past it the mark is refused as too late (TOO_LATE), as a send is
	// past SendMaxWait. This is what keeps every mark inside the space's two minutes, whatever the phone does meanwhile.
	ReadMaxWait time.Duration
	// SendTimeout is the most one send (its chat's lookup included) is given; SendMaxWait the longest a send waits for its turn after the
	// bridge received it, past which it is refused as too late (wire.ts, TEXTS_SEND_TIMEOUT_MS and TEXTS_SEND_BEGIN_WITHIN_MS).
	SendTimeout   time.Duration
	SendMaxWait   time.Duration
	Window        time.Duration // how far back a first fill and a Bring back read: 30 days
	WorkEvery     time.Duration // the heartbeat: how often the space is asked for work (with no held connection; with one, Push.Poll is that pace)
	ReportRetry   time.Duration // how often what the bridge has not yet been able to tell the space (outcomes, the phone's read marks) is told again
	Push          pushConfig    // the held connection to the space (push.go); its Poll is the pace while the connection is down, set from WorkEvery by the command
	ProbeEvery    time.Duration // how often one cheap read proves the connection answers
	Silence       time.Duration // exit when nothing at all was heard from Google or the phone for this long
	SaveEvery     time.Duration // how often the session is compared with what is stored
	ReadyWait     time.Duration // how long to wait for the phone to make this the active browser
	TakeBackAfter time.Duration // how long another browser keeps the web session before it is taken back
	TakeBackGap   time.Duration // the least time between two takings back
	SyncRetry     time.Duration // how long to wait before reading the phone again after a pass that did not complete; doubled for each failure
	SyncRetryMax  time.Duration // the most that wait grows to
	RetryMin      time.Duration // the space down: the first wait, doubled up to RetryMax
	RetryMax      time.Duration
	SignedOutTry  time.Duration // how long to keep trying to tell the space the sign-in ended
	Now           func() time.Time
}

func defaultBridgeConfig(account string) bridgeConfig {
	return bridgeConfig{
		Account:       account,
		Sends:         true,
		Media:         true,
		Pictures:      true,
		PictureStep:   pictureStepTimeout,
		Reads:         true,
		ReadTimeout:   30 * time.Second,
		ReadRetry:     10 * time.Second,
		ReadMaxWait:   readMaxWait,
		SendTimeout:   sendTimeout,
		SendMaxWait:   sendMaxWait,
		Window:        fillDays * 24 * time.Hour,
		WorkEvery:     3 * time.Second,
		ReportRetry:   10 * time.Second,
		Push:          defaultPushConfig(3 * time.Second),
		ProbeEvery:    time.Minute,
		Silence:       5 * time.Minute,
		SaveEvery:     2 * time.Minute,
		ReadyWait:     45 * time.Second,
		TakeBackAfter: time.Minute,
		TakeBackGap:   5 * time.Minute,
		SyncRetry:     30 * time.Second,
		SyncRetryMax:  10 * time.Minute,
		RetryMin:      time.Second,
		RetryMax:      time.Minute,
		SignedOutTry:  time.Minute,
		Now:           time.Now,
	}
}

type bridgeDeps struct {
	Out     *Out
	Gateway PhoneGateway
	Space   Space
	Store   stateStore
	Seed    []byte
	Cfg     bridgeConfig
	// Push opens the held connection the space nudges the bridge on (push.go). Nil: none (TEXTS_PUSH=off), and the bridge asks every WorkEvery as it always did.
	Push pushDialer
}

type fillJob struct {
	done   bool
	ok     bool
	reason string
}

// queuedSend is a text waiting for its turn, with when the bridge received the offer.
type queuedSend struct {
	o  wireOwed
	at time.Time
}

type bridge struct {
	d     bridgeDeps
	out   *Out
	cfg   bridgeConfig
	phone Phone

	cancel context.CancelFunc

	mu            sync.Mutex
	leftOut       map[string]bool
	chats         map[string]Chat
	lastRefresh   time.Time
	state         string
	stateSince    time.Time
	stateReason   string
	posted        struct{ state, since, reason string }
	postedAny     bool
	heard         time.Time
	counts        map[string]int
	saved         []byte
	exit          int
	exited        bool
	fills         map[string]*fillJob
	owed          map[string]owedRead // chats whose read failed, or whose Bring back did not go through
	groupsRefused int                 // group texts the space refused as one that does not carry groups yet, in all (a pass reads the difference)
	groupsOwed    bool                // a push was refused its groups since the last pass began: a pass is owed once the space may carry them
	gapFrom       time.Time           // texts may have been missed since this time (zero: none)
	marksPass     time.Time           // the start of the last pass that completed in full; kept on the volume (marks.go)
	lastEvent     time.Time           // when the last event was handled: the connection was good until then
	takingBack    bool
	lastTakeBack  time.Time
	spaceDown     bool

	// The held connection (push.go), when there is one; reportCh asks the report loop to tell the space what it has not yet been told now, and flushMu keeps the heartbeat's, the workers' and the
	// report loop's tellings one at a time.
	push     *pusher
	reportCh chan struct{}
	flushMu  sync.Mutex

	marksMu    sync.Mutex // one write of the marks at a time, in the order they were made
	marksSaved []byte     // what the volume holds of them

	fillQ    chan string
	resyncCh chan struct{}

	// Sends. A send is offered by the space once; the bridge makes it once. sendsSeen is every repeat KEY it was offered in this
	// run (an offer repeated by a space that forgot is not made twice). It is the key and not the draft's id: a draft the space put back
	// (the phone refused, or the owner said it did not go out) is pressed again under the same draft id and a NEW key, and that is a new
	// send. sendQ is the texts waiting for their turn, each with when it was received (sends go one after another, each given SendTimeout,
	// and one not begun within SendMaxWait of its receipt is refused as too late); sendOut is what became of each send by its key, kept
	// until the space has been told (the heartbeat tells it again if the space was down), and never the reason to send again.
	sendsSeen map[string]bool
	sendQ     chan queuedSend
	sendOut   map[string]wireOutcome

	// Files (media.go). files is the handle to each file the bridge has seen on a message (by chat and message id), learned as messages are read and
	// pushed and bounded; mediaQ is the files the space asked for, mediaBusy those queued or being copied (the space offers each until it is kept), mediaTries
	// how many times each failed to be got, and mediaOut what became of the ones that never will be (told to the space until it has heard). mediaReadQ is the
	// chats to read again for their files, mediaReading those queued or being read.
	files          map[string]*FileInfo
	mediaQ         chan wireOwed
	mediaBusy      map[string]bool
	mediaTries     map[string]int
	mediaOut       map[string]wireOutcome
	mediaReadQ     chan string
	mediaReading   map[string]bool
	mediaReadRetry map[string]time.Time // when a chat whose read did not complete may be tried again
	mediaRetry     map[string]time.Time // when a file that could not be got may be tried again (the space offers it every heartbeat; tries are spaced)

	// Read marks (reads.go). readQ is the marks the space offered, readBusy those queued or being made (the space offers each every heartbeat until it hears), readOut what
	// became of each (kept until the space has been told) and readRetry when a mark the phone did not answer may be tried again. phoneReads are the chats the phone shows read
	// that the space has not been told of yet (the time the phone's latest message was), phoneReadSent what the space was last told of each (so a sweep does not tell it twice).
	readQ         chan wireOwed
	readBusy      map[string]bool
	readOut       map[string]wireOutcome
	readRetry     map[string]time.Time
	readFirst     map[string]time.Time // when each read mark was first offered to this bridge (pruned after ten minutes)
	phoneReads    map[string]time.Time
	phoneReadSent map[string]time.Time
}

func newBridge(d bridgeDeps) *bridge {
	if d.Cfg.Now == nil {
		d.Cfg.Now = time.Now
	}
	var push *pusher
	if d.Push != nil {
		push = newPusher(d.Cfg.Push, d.Push, d.Out)
	}
	return &bridge{
		d:        d,
		out:      d.Out,
		cfg:      d.Cfg,
		push:     push,
		reportCh: make(chan struct{}, 1),
		leftOut:  map[string]bool{},
		chats:    map[string]Chat{},
		counts:   map[string]int{},
		fills:    map[string]*fillJob{},
		owed:     map[string]owedRead{},
		fillQ:    make(chan string, 256),
		resyncCh: make(chan struct{}, 1),

		sendsSeen: map[string]bool{},
		sendQ:     make(chan queuedSend, 64),
		sendOut:   map[string]wireOutcome{},

		files:        map[string]*FileInfo{},
		mediaQ:       make(chan wireOwed, 64),
		mediaBusy:    map[string]bool{},
		mediaTries:   map[string]int{},
		mediaOut:     map[string]wireOutcome{},
		mediaReadQ:   make(chan string, 64),
		mediaReading: map[string]bool{},

		mediaReadRetry: map[string]time.Time{},
		mediaRetry:     map[string]time.Time{},

		readQ:         make(chan wireOwed, 64),
		readBusy:      map[string]bool{},
		readOut:       map[string]wireOutcome{},
		readRetry:     map[string]time.Time{},
		readFirst:     map[string]time.Time{},
		phoneReads:    map[string]time.Time{},
		phoneReadSent: map[string]time.Time{},
	}
}

func (b *bridge) now() time.Time { return b.cfg.Now() }

func (b *bridge) count(name string, n int) {
	b.mu.Lock()
	b.counts[name] += n
	b.mu.Unlock()
}

func (b *bridge) markHeard() {
	b.mu.Lock()
	b.heard = b.now()
	b.mu.Unlock()
}

// finish asks the bridge to end with a code; the first one wins.
func (b *bridge) finish(code int) {
	b.mu.Lock()
	if !b.exited {
		b.exited, b.exit = true, code
	}
	b.mu.Unlock()
	b.cancel()
}

func (b *bridge) isLeftOut(id string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.leftOut[id]
}

func (b *bridge) setLeftOut(ids []string) {
	m := make(map[string]bool, len(ids))
	for _, id := range ids {
		m[id] = true
	}
	b.mu.Lock()
	b.leftOut = m
	b.mu.Unlock()
}

func (b *bridge) addLeftOut(ids []string) {
	b.mu.Lock()
	for _, id := range ids {
		b.leftOut[id] = true
	}
	b.mu.Unlock()
}

func (b *bridge) setState(state string, since time.Time, reason string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.state == state && b.stateReason == reason && (state != statePhoneNotAnswers || !b.stateSince.IsZero()) {
		return
	}
	b.state, b.stateSince, b.stateReason = state, since, reason
}

func (b *bridge) currentState() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.state
}

func (b *bridge) requestSync() {
	select {
	case b.resyncCh <- struct{}{}:
	default:
	}
}

// runBridge connects the stored session and carries texts until it is told to stop (0), the
// connection fails or goes silent (1) or Google ends the sign-in (78).
func runBridge(ctx context.Context, d bridgeDeps) int {
	b := newBridge(d)
	out := d.Out

	session, err := d.Store.Load(d.Seed)
	if err != nil {
		out.Errorf("%s\n", out.Say(err))
		if errors.Is(err, errNoSession) {
			b.reportSignedOut(ctx, "NO_SESSION")
			return exitSignedOut
		}
		return exitFailed
	}
	out.ProtectJSON(session)

	phone, err := d.Gateway.OpenPhone(ctx, session)
	if err != nil {
		var ended *LoginEndedError
		if errors.As(err, &ended) {
			out.Errorf("SIGNED OUT: %s\n", out.Say(err))
			b.reportSignedOut(ctx, ended.Reason)
			return exitSignedOut
		}
		if ctx.Err() != nil {
			return exitStopped
		}
		out.Errorf("could not connect: %s\n", out.Say(err))
		return exitFailed
	}
	b.phone = phone

	rctx, cancel := context.WithCancel(ctx)
	b.cancel = cancel
	defer cancel()
	defer func() {
		b.saveSession()
		phone.Close()
	}()

	b.markHeard()
	b.mu.Lock()
	b.lastEvent = b.now() // connected: what the space holds at the first work answer covers everything before
	b.mu.Unlock()
	b.setState(stateCatchingUp, time.Time{}, "")
	b.saveSession()
	b.restoreMarks()
	held := b.waitActive(rctx)
	out.Printf("connected; reading the space's left-out list and what it holds\n")

	// Nothing is read or pushed before the left-out list is known.
	newest, ok := b.fetchWork(rctx, true)
	if !ok {
		return b.code(exitStopped)
	}

	var wg sync.WaitGroup
	run := func(f func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			f()
		}()
	}
	run(func() { b.syncLoop(rctx, newest) })
	run(func() { b.workLoop(rctx) })
	run(func() { b.reportLoop(rctx) })
	if b.push != nil {
		run(func() { b.push.run(rctx) })
	}
	run(func() { b.fillWorker(rctx) })
	run(func() { b.sendWorker(rctx) })
	run(func() { b.mediaWorker(rctx) })
	run(func() { b.readWorker(rctx) })
	run(func() { b.watchLoop(rctx) })
	run(func() { b.probeLoop(rctx) })
	run(func() { b.saveLoop(rctx) })

	for _, ev := range held {
		b.handleEvent(rctx, ev)
	}
	events := phone.Events()
loop:
	for {
		select {
		case <-rctx.Done():
			break loop
		case ev, open := <-events:
			if !open {
				b.out.Errorf("the phone's event stream ended\n")
				b.finish(exitFailed)
				break loop
			}
			b.handleEvent(rctx, ev)
		}
	}
	cancel()
	wg.Wait()
	b.logTotals()
	return b.code(exitStopped)
}

// code is the exit code a finish asked for, or the default.
func (b *bridge) code(def int) int {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.exited {
		return b.exit
	}
	return def
}

// waitActive reads the live stream until the phone says this browser is the active one (or the
// time is up), and returns what it read so the main loop handles it after.
func (b *bridge) waitActive(ctx context.Context) []PhoneEvent {
	var held []PhoneEvent
	timer := time.NewTimer(b.cfg.ReadyWait)
	defer timer.Stop()
	for {
		select {
		case ev, ok := <-b.phone.Events():
			if !ok {
				return held
			}
			held = append(held, ev)
			if ev.Kind == EvActive || ev.Kind == EvSignedOut || ev.Kind == EvFatal {
				return held
			}
		case <-timer.C:
			b.out.Printf("the phone did not say this browser is active in time; going on\n")
			return held
		case <-ctx.Done():
			return held
		}
	}
}

// ---- the space: work, the heartbeat ----

// fetchWork asks the space for work until it answers (a growing wait while it is down), applies the
// left-out list and queues what is owed. It returns the newest message held per chat when asked.
func (b *bridge) fetchWork(ctx context.Context, wantNewest bool) (map[string]wireNewest, bool) {
	delay := b.cfg.RetryMin
	for {
		w, err := b.d.Space.Work(ctx, b.workRequest(wantNewest))
		if err == nil {
			b.spaceUp()
			b.setLeftOut(w.LeftOut)
			b.queueOwed(w.Owed)
			b.queueMediaRead(w.MediaRead)
			return w.Newest, true
		}
		if ctx.Err() != nil {
			return nil, false
		}
		if b.spaceFailed(err) {
			return nil, false
		}
		if !sleepCtx(ctx, delay) {
			return nil, false
		}
		delay = min(delay*2, b.cfg.RetryMax)
	}
}

// spaceFailed logs a failed call (once per outage) and says whether it ends the bridge: the inbox
// holding another phone's account will never take anything, and a restart will not change that.
func (b *bridge) spaceFailed(err error) bool {
	var se *SpaceError
	if errors.As(err, &se) && se.WrongAccount() {
		b.out.Errorf("%s\n", errAccountMismatch)
		b.finish(exitFailed)
		return true
	}
	b.mu.Lock()
	first := !b.spaceDown
	b.spaceDown = true
	b.mu.Unlock()
	if first {
		b.out.Errorf("%s; trying again, with the texts held in memory\n", b.out.Say(errors.New(describeSpaceError(err))))
	}
	return false
}

func (b *bridge) spaceUp() {
	b.mu.Lock()
	was := b.spaceDown
	b.spaceDown = false
	b.mu.Unlock()
	if was {
		b.out.Printf("the space answers again\n")
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// workRequest is the work call with this bridge's capability flags: a space that knows a flag offers the work it stands for, one that does not ignores it.
func (b *bridge) workRequest(wantNewest bool) wireWorkRequest {
	return wireWorkRequest{Account: wireAccount{ID: b.cfg.Account}, Newest: wantNewest, Sends: b.cfg.Sends, Media: b.cfg.Media, Pictures: b.cfg.Pictures, Reads: b.cfg.Reads}
}

// workLoop is the heartbeat: it asks the space for work, which is also how the space knows the bridge is there. WHEN it asks is the held connection's to say (push.go): on the space's nudge, at once on every
// connection, once a minute while the connection is up, and every few seconds (Push.Poll, or WorkEvery with no held connection) while it is down or when there is none (TEXTS_PUSH=off, or a space with no socket path), which is the old heartbeat unchanged. An
// answer that gave the bridge NEW work to do (an offer it queued, not one it already held, had answered or was waiting to retry) is followed by another ask at that pace, and so is an outcome the space took (pusher.again), so a drain that goes a few chats at a time goes at the pace it always did, and so is a space that did not answer; an answer that only offers again what the bridge holds (a file waiting for a silent phone) is followed by the minute's net. Every ask is counted by
// reason, said in the log every ten minutes and when the bridge stops: numbers, never a word of a message.
func (b *bridge) workLoop(ctx context.Context) {
	var tick *time.Ticker
	if b.push == nil {
		tick = time.NewTicker(b.cfg.WorkEvery)
		defer tick.Stop()
	}
	asks := map[askReason]int{}
	from := b.now()
	say := func() {
		if len(asks) == 0 {
			return
		}
		names := make([]string, 0, len(asks))
		for r := range asks {
			names = append(names, string(r))
		}
		sort.Strings(names)
		line := ""
		for _, n := range names {
			line += fmt.Sprintf(" %s=%d", n, asks[askReason(n)])
		}
		b.out.Printf("asks of the space since %s:%s\n", from.UTC().Format("15:04:05"), line)
		asks = map[askReason]int{}
		from = b.now()
	}
	defer say()
	more := false
	for {
		reason := askPoll
		if b.push != nil {
			r, ok := b.push.next(ctx, more)
			if !ok {
				return
			}
			reason = r
		} else {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
		asks[reason]++
		if b.now().Sub(from) >= asksLoggedEvery {
			say()
		}
		w, err := b.d.Space.Work(ctx, b.workRequest(false))
		if err != nil {
			if ctx.Err() == nil {
				b.spaceFailed(err)
			}
			// the space did not answer: asked again at the old pace, not after a minute of waiting for a nudge it may not have been able to send
			more = true
			continue
		}
		b.spaceUp()
		b.setLeftOut(w.LeftOut)
		// the next ask comes at the old pace only if this answer gave the bridge something NEW to do; an answer that offers again what it already holds (a file waiting for the phone, a send in flight) is followed by
		// the minute's net, and what the bridge finishes is told, and a settled outcome asks again at once (pusher.again)
		acted := b.queueOwed(w.Owed)
		acted = b.queueMediaRead(w.MediaRead) || acted
		more = acted
		b.flushOutcomes(ctx)
		b.flushPhoneReads(ctx)
	}
}

// asksLoggedEvery is how often the bridge says how many times it asked the space, and why.
const asksLoggedEvery = 10 * time.Minute

// pushAgain says to the held connection that something the bridge did was taken or finished, so the next ask comes at the old pace once (pusher.again). With no held connection the heartbeat is already that pace.
func (b *bridge) pushAgain() {
	if b.push != nil {
		b.push.again()
	}
}

// reportSoon asks the report loop to tell the space what it has not been told yet, now: a change the bridge made that the space has not heard (the phone's read marks). It never blocks.
func (b *bridge) reportSoon() {
	select {
	case b.reportCh <- struct{}{}:
	default:
	}
}

// reportLoop tells the space what became of the bridge's work and what the phone shows read, right after it is known (reportSoon; the workers tell their outcomes themselves as soon as they have them) and
// again every ReportRetry while there is anything the space has not taken, so none of it waits for the next ask, which with a held connection may be a minute away. A telling that finds nothing owed
// makes no call.
func (b *bridge) reportLoop(ctx context.Context) {
	t := time.NewTicker(b.cfg.ReportRetry)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-b.reportCh:
		}
		b.flushOutcomes(ctx)
		b.flushPhoneReads(ctx)
	}
}

// queueOwed takes the work the space offers: the fills (it offers each until an outcome settles it) and the texts to send (it offers
// each once).
func (b *bridge) queueOwed(owed []wireOwed) (acted bool) {
	for _, o := range owed {
		switch o.Kind {
		case "fill":
			acted = b.queueFill(o) || acted
		case "send":
			acted = b.queueSend(o) || acted
		case "media":
			if b.cfg.Media {
				acted = b.queueMedia(o) || acted
			}
		case "read":
			// a read mark is made only by a bridge that says it makes them: with the switch off an offer is ignored and never reported
			if b.cfg.Reads {
				acted = b.queueRead(o) || acted
			}
		default:
			// a kind this bridge does not know: ignored and never reported
		}
	}
	return acted
}

// queueFill, queueSend, queueMedia and queueRead each say whether they TOOK the offer as new work for a worker: an offer already held, already answered, waiting for its retry or that did not fit is not, and an
// ask that took nothing new is not followed by another at the old pace (workLoop).
func (b *bridge) queueFill(o wireOwed) bool {
	b.mu.Lock()
	_, have := b.fills[o.ChatID]
	b.mu.Unlock()
	if have {
		return false
	}
	select {
	case b.fillQ <- o.ChatID:
		b.mu.Lock()
		b.fills[o.ChatID] = &fillJob{}
		b.mu.Unlock()
		return true
	default:
		return false
	}
}

// queueSend takes a text to send. It is taken once: the offer of a draft already taken (or one the bridge cannot even read) is not
// made again, and a send that does not fit the queue is not made at all (the space then says "check your phone": a send the bridge was
// offered and did not make is never repeated, and one made twice could be delivered twice).
func (b *bridge) queueSend(o wireOwed) bool {
	if o.MessageID == "" || !sendKeyRe.MatchString(o.Key) {
		return false
	}
	b.mu.Lock()
	seen := b.sendsSeen[o.Key]
	b.sendsSeen[o.Key] = true
	b.mu.Unlock()
	if seen {
		b.count("sends offered again (not repeated)", 1)
		return false
	}
	select {
	case b.sendQ <- queuedSend{o: o, at: b.now()}:
		return true
	default:
		b.out.Errorf("a text to send did not fit the queue; it is not made\n")
		return false
	}
}

func (b *bridge) flushOutcomes(ctx context.Context) {
	b.flushMu.Lock()
	defer b.flushMu.Unlock()
	b.mu.Lock()
	var batch []wireOutcome
	var fillIDs, sendIDs, mediaIDs, readIDs []string
	for id, j := range b.fills {
		if !j.done {
			continue
		}
		o := wireOutcome{Kind: "fill", ChatID: id, OK: j.ok}
		if !j.ok {
			o.Reason = j.reason
		}
		batch = append(batch, o)
		fillIDs = append(fillIDs, id)
	}
	for key, o := range b.sendOut {
		batch = append(batch, o)
		sendIDs = append(sendIDs, key)
	}
	for key, o := range b.mediaOut {
		batch = append(batch, o)
		mediaIDs = append(mediaIDs, key)
	}
	for key, o := range b.readOut {
		batch = append(batch, o)
		readIDs = append(readIDs, key)
	}
	b.mu.Unlock()
	if len(batch) == 0 {
		return
	}
	// one order for a batch, sends after fills, each by its id: the same every time
	sort.Slice(batch, func(i, j int) bool {
		if batch[i].Kind != batch[j].Kind {
			return batch[i].Kind < batch[j].Kind
		}
		if batch[i].ChatID != batch[j].ChatID {
			return batch[i].ChatID < batch[j].ChatID
		}
		if batch[i].ID != batch[j].ID {
			return batch[i].ID < batch[j].ID
		}
		if batch[i].UpTo != batch[j].UpTo {
			return batch[i].UpTo < batch[j].UpTo
		}
		return batch[i].MessageID < batch[j].MessageID
	})
	if len(batch) > 100 {
		batch = batch[:100]
	}
	if _, err := b.d.Space.Outcomes(ctx, wireOutcomes{Account: wireAccount{ID: b.cfg.Account}, Outcomes: batch}); err != nil {
		return // the next heartbeat tells it again
	}
	told := map[string]bool{}
	for _, o := range batch {
		switch o.Kind {
		case "send":
			told["s:"+o.Key] = true
		case "media":
			told["m:"+o.ChatID+":"+o.ID] = true
		case "read":
			told["r:"+o.ChatID+":"+o.UpTo] = true
		default:
			told["f:"+o.ChatID] = true
		}
	}
	b.pushAgain()
	b.mu.Lock()
	for _, id := range fillIDs {
		if told["f:"+id] {
			delete(b.fills, id)
		}
	}
	for _, id := range sendIDs {
		if told["s:"+id] {
			delete(b.sendOut, id)
		}
	}
	for _, id := range mediaIDs {
		if told["m:"+id] {
			delete(b.mediaOut, id)
		}
	}
	for _, id := range readIDs {
		if told["r:"+id] {
			delete(b.readOut, id)
		}
	}
	b.mu.Unlock()
}

// ---- sending ----

// sendWorker makes the texts the space offered, one after another. Nothing here makes a send twice: a send that fails in a way that does not
// prove nothing was sent is not reported and not tried again.
func (b *bridge) sendWorker(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case q := <-b.sendQ:
			b.doSend(ctx, q.o, q.at)
		}
	}
}

// doSend makes one send and keeps what became of it for the space.
func (b *bridge) doSend(ctx context.Context, o wireOwed, received time.Time) {
	refuse := func(reason string) {
		b.setSendOutcome(wireOutcome{Kind: "send", MessageID: o.MessageID, Key: o.Key, OK: false, Reason: reason})
		b.count("sends refused", 1)
	}
	// The space lets the owner answer for a send that was offered once SendInFlight has passed, so one this bridge begins later than SendMaxWait after
	// it was offered (the sends ahead of it were slow) could still go out after the owner was told to check their phone and had sent it again:
	// it is refused instead, and nothing was sent.
	if b.now().Sub(received) > b.cfg.SendMaxWait {
		refuse("TOO_LATE")
		return
	}
	// One send, the chat's lookup included, is given SendTimeout: the sends behind it wait for it, and the space counts on that bound. A send that carries a picture has
	// two more steps (its fetch from the space and its upload to Google), each given PictureStep, and the space counts on that bound too (wire.ts, TEXTS_PICTURE_IN_FLIGHT_MS).
	limit := b.cfg.SendTimeout
	if o.Picture != nil {
		limit += 2 * b.cfg.PictureStep
	}
	sctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	words := strings.TrimSpace(o.Text)
	// Words are needed, except under a picture, which can speak for itself; under one they are at most a caption's length.
	if words == "" && o.Picture == nil {
		refuse("EMPTY")
		return
	}
	if utf16Len(words) > maxSendText || (o.Picture != nil && utf16Len(words) > maxCaption) {
		refuse("TOO_LONG")
		return
	}
	job := SendJob{Key: o.Key, Text: words}
	switch {
	case o.To != "" && o.ChatID == "":
		if !e164Re.MatchString(o.To) {
			refuse("NUMBER_NOT_TEXTABLE")
			return
		}
		job.To = o.To
	case o.ChatID != "" && o.To == "":
		// a chat the owner left out is never written into either: nothing of it goes through here, in or out
		if b.isLeftOut(o.ChatID) {
			refuse("LEFT_OUT")
			return
		}
		chat, found, err := b.lookupChat(sctx, o.ChatID)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			refuse(sendReadReason(err))
			return
		}
		if !found {
			refuse("UNKNOWN_CHAT")
			return
		}
		// A person's chat and a group are answered; a business sender's (a short code, a named sender, a business chat) is not.
		if chat.Kind != kindPerson && chat.Kind != kindGroup {
			refuse("BUSINESS_SENDER")
			return
		}
		job.ChatPhoneID = chat.PhoneID
	default:
		refuse("UNKNOWN_CHAT") // exactly one of a chat and a number
		return
	}
	// The picture is fetched last, once everything that can be refused cheaply has been, and checked before it goes anywhere: a failure here is certain, nothing was sent.
	if o.Picture != nil {
		pic, reason := b.fetchPicture(sctx, o)
		if reason != "" {
			if ctx.Err() != nil {
				return
			}
			refuse(reason)
			return
		}
		job.Picture = pic
	}
	res, err := b.phone.Send(sctx, job)
	var refused *SendRefusedError
	switch {
	case err == nil:
		out := wireOutcome{Kind: "send", MessageID: o.MessageID, Key: o.Key, OK: true, At: isoTime(b.now())}
		if job.To != "" && res.Chat != nil {
			wc := wireChatOf(*res.Chat)
			out.Chat = &wc
			b.mu.Lock()
			b.chats[res.Chat.ID] = *res.Chat
			b.mu.Unlock()
		}
		b.setSendOutcome(out)
		b.count("sends made", 1)
	case errors.As(err, &refused):
		refuse(sanitizeReason(refused.Reason))
	default:
		// The phone may still send it, so nothing is reported and nothing is repeated: the space shows "check your phone".
		b.count("sends not answered (not repeated)", 1)
		b.out.Errorf("a send was not answered (%s); the text may still go out and is not sent again\n", b.out.Say(err))
	}
	b.flushOutcomes(ctx)
}

func (b *bridge) setSendOutcome(o wireOutcome) {
	b.mu.Lock()
	b.sendOut[o.Key] = o
	b.mu.Unlock()
}

// lookupChat finds a chat by the wire's id: in what the bridge already knows, else in the phone's whole list.
func (b *bridge) lookupChat(ctx context.Context, id string) (Chat, bool, error) {
	b.mu.Lock()
	chat, ok := b.chats[id]
	b.mu.Unlock()
	if ok {
		return chat, true, nil
	}
	chats, err := b.phone.Chats(ctx, time.Time{})
	if err != nil {
		return Chat{}, false, err
	}
	b.cacheChats(chats)
	b.mu.Lock()
	chat, ok = b.chats[id]
	b.mu.Unlock()
	return chat, ok, nil
}

// sendReadReason is the short code for a send that could not even find its chat: nothing was sent.
func sendReadReason(err error) string {
	if errors.Is(err, errPhoneSilent) {
		return "PHONE_NOT_ANSWERING"
	}
	return "PHONE_UNREACHABLE"
}

// ---- the first fill and the catch-up ----

type syncStats struct {
	chats, behind, filled int
	msgs                  int
	leftOut               int
	readFailed            int
	refused               int // group texts the space refused during the pass (a space from before groups)
}

// syncLoop reads the phone against what the space holds: once at the start with what the first
// work request answered, then again whenever something may have been missed (the connection came
// back, the phone answered again, another browser gave the session up, events were dropped).
//
// THE SNAPSHOT IS KEPT UNTIL A PASS COMPLETES IN FULL. `held` is what the space said it holds per
// chat when the pass began, and the pass reads each chat back to it. A pass that fails or covers only
// part (the listing fails, the phone does not answer, a chat's read fails, a push does not go
// through) does not replace it: the next pass is made against the same marks (a fresh answer is
// merged in, the earlier mark of each chat winning, a chat the old one lacked staying lacking), so a
// live text that lands meanwhile, and moves the space's mark past a text this pass never got to,
// cannot hide that text. Only a pass that read and pushed everything it needed lets the marks go.
// A retry waits longer each time it fails (SyncRetry doubling up to SyncRetryMax), starts again from
// SyncRetry once a pass completes, and does not change what the Texts card says: only a pass an
// event asked for says catching-up.
func (b *bridge) syncLoop(ctx context.Context, newest map[string]wireNewest) {
	held := newest
	delay := b.cfg.SyncRetry
	for {
		passStart := b.now()
		stats, done, err := b.catchUp(ctx, held)
		if ctx.Err() != nil {
			return
		}
		complete := false
		switch {
		case err != nil:
			if errors.Is(err, errPhoneSilent) {
				b.setState(statePhoneNotAnswers, b.now(), "")
			}
			b.out.Errorf("reading the phone failed (%s); trying again in %s\n", b.out.Say(err), delay)
		default:
			complete = stats.readFailed == 0 && stats.refused == 0
			b.out.Printf("catch-up: %d chats read (%d new to the space, %d behind it), %d messages sent, %d left out, %d reads failed\n",
				stats.chats, stats.filled, stats.behind, stats.msgs, stats.leftOut, stats.readFailed)
			// The phone was listed and answered: the bridge is live, whatever one chat's read did.
			b.mu.Lock()
			if b.state == stateCatchingUp {
				b.state, b.stateSince, b.stateReason = stateLive, time.Time{}, ""
			}
			b.mu.Unlock()
			if stats.readFailed > 0 {
				b.out.Errorf("%d chats could not be read; they are read again in %s\n", stats.readFailed, delay)
			}
			if stats.refused > 0 {
				b.out.Errorf("the groups are read again in %s, in case the space carries them by then\n", delay)
			}
		}
		if complete {
			b.advanceGood(passStart)
			delay = b.cfg.SyncRetry
		} else {
			// What this pass did finish is done for good; the rest stays against the old marks.
			held = advanceDone(held, done)
		}
		// Wait for something that may have been missed, or, while the pass was not complete or a
		// Bring back is still owed, for the time to try again.
		retry := !complete || b.hasOwedReads()
		byEvent, ok := b.waitForSync(ctx, retry, delay)
		if !ok {
			return
		}
		if byEvent {
			b.setStateIfNot(stateCatchingUp)
		}
		fresh, ok := b.fetchWork(ctx, true)
		if !ok {
			return
		}
		if complete {
			held = fresh
		} else {
			held = mergeSnapshots(held, fresh)
			delay = min(delay*2, b.cfg.SyncRetryMax)
		}
	}
}

// mergeSnapshots makes the marks a pass that follows a failed one is made against: for each chat both
// snapshots name, the earlier mark; a chat either lacks stays lacking (the space holds nothing of
// it, or held nothing when the first pass began, and is read back the whole window).
func mergeSnapshots(old, fresh map[string]wireNewest) map[string]wireNewest {
	out := make(map[string]wireNewest, len(old))
	for id, o := range old {
		f, ok := fresh[id]
		if !ok {
			continue
		}
		if mustParse(f.At).Before(mustParse(o.At)) {
			out[id] = f
		} else {
			out[id] = o
		}
	}
	return out
}

// advanceDone moves the mark of each chat a failed pass read and pushed in full up to what it
// covered, so a chat that always reads well is not read back again for ever because another does not.
func advanceDone(held map[string]wireNewest, done map[string]time.Time) map[string]wireNewest {
	out := make(map[string]wireNewest, len(held))
	for id, h := range held {
		out[id] = h
	}
	for id, at := range done {
		if h, ok := out[id]; !ok || mustParse(h.At).Before(at) {
			out[id] = wireNewest{ID: out[id].ID, At: isoTime(at)}
		}
	}
	return out
}

func mustParse(s string) time.Time {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{} // an unreadable mark is the earliest: the chat is read back the whole window
	}
	return t
}

// waitForSync blocks until the phone should be read again: something asked for it (byEvent), or,
// when a retry is wanted, the delay has passed. ok is false when the bridge is stopping.
func (b *bridge) waitForSync(ctx context.Context, retry bool, delay time.Duration) (byEvent, ok bool) {
	var timer <-chan time.Time
	if retry {
		t := time.NewTimer(delay)
		defer t.Stop()
		timer = t.C
	}
	// A Bring back that fails while the bridge waits (the fill worker is apart from this loop) is owed from then on.
	poll := time.NewTicker(b.cfg.SyncRetry)
	defer poll.Stop()
	for {
		select {
		case <-ctx.Done():
			return false, false
		case <-b.resyncCh:
			return true, true
		case <-timer:
			return false, true
		case <-poll.C:
			if !retry && b.hasOwedReads() {
				return false, true
			}
		}
	}
}

// advanceGood says the connection and the space agree up to the start of a pass that completed.
func (b *bridge) advanceGood(passStart time.Time) {
	b.mu.Lock()
	if passStart.After(b.lastEvent) {
		b.lastEvent = passStart
	}
	if passStart.After(b.marksPass) {
		b.marksPass = passStart
	}
	b.mu.Unlock()
	b.saveMarks()
}

// ---- what is still owed: the gap, and the chats whose read failed ----
//
// The space's "newest held per chat" says where to read back to, and a live text moves it forward.
// So a text that was missed (a read that failed, a connection that dropped, a Bring back that did
// not go through) and then a newer live text in the same chat would leave the missed one below the
// space's mark, and nothing would ever read it again. The bridge therefore remembers, in memory,
// what it still owes the space and reads back to the older of that and the space's mark until a
// read succeeds:
//
//   - a GAP: from the last moment the connection was known good (the last event handled, less a
//     margin for the phone's and the bridge's clocks) every chat with a message since is read back to
//     that moment, whatever the space holds. It is opened by a reconnect, the phone answering again,
//     the session taken and given back, and dropped events; it is taken by the next catch-up and
//     given back if that catch-up fails.
//   - an OWED READ per chat: the `since` a read of that chat failed with, or the start of a Bring
//     back that failed; it stays until a read of that chat succeeds, and a retry is scheduled.
//
// What a restart must not forget is kept on the volume (marks.go): the start of the last complete
// pass (a restart opens a gap from it) and the chats whose Bring back is owed. The gap and the failed
// reads of a pass are not kept as such: the start of the last complete pass reaches back past them.

// gapMargin is how far before the last event handled a gap is taken to start: the library finds out
// that the phone is gone minutes after it went.
const gapMargin = 10 * time.Minute

type owedRead struct {
	since  time.Time
	mirror bool // the read is of history (a Bring back), not of texts the space is behind on
}

// openGap records that texts may have been missed since the connection was last known good.
func (b *bridge) openGap(lastGood time.Time) {
	from := lastGood.Add(-gapMargin)
	if floor := b.now().Add(-b.cfg.Window); from.Before(floor) {
		from = floor
	}
	b.addGap(from)
}

func (b *bridge) addGap(from time.Time) {
	b.mu.Lock()
	if b.gapFrom.IsZero() || from.Before(b.gapFrom) {
		b.gapFrom = from
	}
	b.mu.Unlock()
}

// takeGap hands the open gap to a catch-up, which owes it back if it fails.
func (b *bridge) takeGap() time.Time {
	b.mu.Lock()
	defer b.mu.Unlock()
	g := b.gapFrom
	b.gapFrom = time.Time{}
	return g
}

func (b *bridge) setOwed(chatID string, since time.Time, mirror bool) {
	b.mu.Lock()
	if old, ok := b.owed[chatID]; ok {
		if old.since.Before(since) {
			since = old.since
		}
		mirror = mirror || old.mirror
	}
	b.owed[chatID] = owedRead{since: since, mirror: mirror}
	b.mu.Unlock()
	b.saveMarks()
}

func (b *bridge) owedFor(chatID string) (owedRead, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	o, ok := b.owed[chatID]
	return o, ok
}

func (b *bridge) clearOwed(chatID string) {
	b.mu.Lock()
	delete(b.owed, chatID)
	b.mu.Unlock()
	b.saveMarks()
}

func (b *bridge) hasOwedReads() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.owed) > 0 || b.groupsOwed
}

// setStateIfNot goes to catching-up unless the state is one that must be reported until it ends.
func (b *bridge) setStateIfNot(state string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch b.state {
	case stateSignedOut:
		return
	case statePhoneNotAnswers, stateSessionTaken:
		// stays until the event that ends it; the catch-up that follows still runs
		return
	}
	b.state, b.stateSince, b.stateReason = state, time.Time{}, ""
}

type pushItem struct {
	chat Chat
	msgs []wireMessage
}

// catchUp lists the phone's conversations with a message in the window, and for each carried chat
// that is newer than what the space holds reads it back to that and pushes it.
//
// It returns the chats it read AND pushed in full (and the time they cover), so a pass that is not
// complete still lets those go; nothing is marked done, and no owed read is cleared, before the push
// that carries it has gone through.
func (b *bridge) catchUp(ctx context.Context, newest map[string]wireNewest) (st syncStats, done map[string]time.Time, err error) {
	cutoff := b.now().Add(-b.cfg.Window)
	gap := b.takeGap()
	b.mu.Lock()
	b.groupsOwed = false // this pass reads whatever was refused; a refusal during it sets it again
	refusedBefore := b.groupsRefused
	b.mu.Unlock()
	defer func() {
		if (err != nil || st.readFailed > 0 || st.refused > 0) && !gap.IsZero() {
			b.addGap(gap) // the gap is still owed: a pass that did not cover everything did not cover it
		}
	}()
	chats, err := b.phone.Chats(ctx, cutoff)
	if err != nil {
		return st, nil, err
	}
	b.cacheChats(chats)
	listed := make(map[string]bool, len(chats))
	var fill, behind []pushItem
	for _, chat := range chats {
		listed[chat.ID] = true
		if b.isLeftOut(chat.ID) {
			st.leftOut++
			b.clearOwed(chat.ID) // nothing is owed of a chat the owner left out
			continue             // not even read
		}
		// Where to read back to: the space's newest held (or the window, for a chat it holds
		// nothing of), and further back for what is still owed: the gap (a chat with a message
		// since it opened) and a Bring back that did not go through. A live text moves the
		// space's newest past a text that was missed, so the space's mark alone cannot find it.
		base := cutoff
		held, has := newest[chat.ID]
		needed := !has
		if has {
			at, perr := time.Parse(time.RFC3339Nano, held.At)
			if perr != nil {
				at = cutoff
			}
			base = at
			needed = chat.Last.Truncate(time.Millisecond).After(at)
		}
		since, mirror := base, !has
		if !gap.IsZero() && !chat.Last.Before(gap) {
			needed = true
			since = earlier(since, gap)
		}
		if ow, owing := b.owedFor(chat.ID); owing {
			needed = true
			since = earlier(since, ow.since)
			mirror = mirror || ow.mirror
		}
		if !needed {
			continue // the space already holds the chat's newest message
		}
		msgs, rerr := b.phone.Messages(ctx, chat, since)
		if rerr != nil {
			if ctx.Err() != nil {
				return st, nil, ctx.Err()
			}
			if errors.Is(rerr, errPhoneSilent) {
				return st, nil, rerr // whatever was read before is read again: nothing is done until it is pushed
			}
			// not complete: the pass keeps its old marks, and syncLoop tries again
			st.readFailed++
			continue
		}
		st.chats++
		wire := b.wireMessages(chat, msgs, since, false)
		st.msgs += len(wire)
		if mirror {
			st.filled++
			fill = append(fill, pushItem{chat, wire})
		} else {
			st.behind++
			behind = append(behind, pushItem{chat, wire})
		}
	}
	// A read owed of a chat with nothing in the window is owed nothing.
	b.mu.Lock()
	for id := range b.owed {
		if !listed[id] {
			delete(b.owed, id)
		}
	}
	b.mu.Unlock()
	b.saveMarks()
	// A chat the space holds nothing of (or a Bring back) is filed with the phone's read state and
	// reopens nothing; a chat the space was behind on is sent as new, so a closed conversation that
	// got a text while the bridge was away opens again.
	if err = b.emit(ctx, fill, true); err != nil {
		return st, nil, err
	}
	if err = b.emit(ctx, behind, false); err != nil {
		return st, nil, err
	}
	b.mu.Lock()
	st.refused = b.groupsRefused - refusedBefore
	b.mu.Unlock()
	// What the phone shows read is told to the space as read marks (after the messages they are about were pushed): a chat read on the phone while the bridge was away
	// is read in the space after the catch-up. The phone's own state, never anything of ours, and never sent back.
	var shownRead []Chat
	for _, c := range chats {
		if !c.Unread {
			shownRead = append(shownRead, c)
		}
	}
	b.notePhoneReads(shownRead)
	// Pushed: now, and only now, these chats are covered and a Bring back owed of them is paid. A space that refused
	// groups says how many texts, not of which chat: no group is covered by a pass it refused any in (a group it did
	// store is only read again, and the space holds that text already).
	done = map[string]time.Time{}
	for _, it := range append(fill, behind...) {
		if st.refused > 0 && it.chat.Kind == kindGroup {
			continue
		}
		done[it.chat.ID] = it.chat.Last.Truncate(time.Millisecond)
		b.clearOwed(it.chat.ID)
	}
	return st, done, nil
}

// earlier is the older of two times.
func earlier(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

func (b *bridge) cacheChats(chats []Chat) {
	b.mu.Lock()
	for _, c := range chats {
		b.chats[c.ID] = c
	}
	b.lastRefresh = b.now()
	b.mu.Unlock()
}

// wireMessages sorts a chat's messages oldest first and puts them in the wire's shape. The phone
// gives a chat's read state, not a message's: in a chat it marks unread, what came in after the owner's
// last reply is unread (it may be fewer than that, never more), and everything else is read.
// `live` is a text the phone just told of: unread unless it is the owner's own.
func (b *bridge) wireMessages(chat Chat, msgs []TextMsg, since time.Time, live bool) []wireMessage {
	sort.SliceStable(msgs, func(i, j int) bool {
		if !msgs[i].At.Equal(msgs[j].At) {
			return msgs[i].At.Before(msgs[j].At)
		}
		return msgs[i].ID < msgs[j].ID
	})
	var lastOut time.Time
	for _, m := range msgs {
		if m.Out && m.At.After(lastOut) {
			lastOut = m.At
		}
	}
	out := make([]wireMessage, 0, len(msgs))
	for _, m := range msgs {
		if m.At.Truncate(time.Millisecond).Before(since.Truncate(time.Millisecond)) {
			continue
		}
		read := m.Out || (!live && (!chat.Unread || !m.At.After(lastOut)))
		wm := wireMessage{
			ChatID: chat.ID,
			ID:     m.ID,
			At:     isoTime(m.At),
			Out:    m.Out,
			Text:   clipUTF16(m.Text, maxText),
			Read:   read,
		}
		if m.Out {
			wm.Key = m.Key
		}
		switch {
		case m.File != nil && b.cfg.Media:
			wm.File = &wireFile{Kind: m.File.Kind, Size: m.File.Size, Mime: m.File.Mime}
			b.rememberFile(chat.ID, m.ID, m.File)
			if m.File.copied() && !m.File.Ref.usable() {
				b.count("files told by their type before the phone gave their handle", 1)
			}
		case m.File != nil && m.TextWithLabels != "":
			// files are off: the words are what a bridge that copies no files pushes, with the file's label, and no file is named
			wm.Text = clipUTF16(m.TextWithLabels, maxText)
		}
		if chat.Kind == kindGroup && !m.Out && m.Sender != nil {
			wm.Sender = &wireSender{Address: m.Sender.Address, Name: m.Sender.Name}
		}
		out = append(out, wm)
	}
	return out
}

func wireChatOf(c Chat) wireChat {
	w := wireChat{ID: c.ID, Kind: c.Kind, Name: c.Name}
	if c.Kind != kindGroup {
		w.Address = c.Address
	} else {
		for _, m := range c.Members {
			w.Members = append(w.Members, wireSender{Address: m.Address, Name: m.Name})
		}
	}
	return w
}

// emit hands messages to the space port in pushes under the wire's bounds. THIS IS THE ONE PLACE
// every path reaches before the port: a chat on the left-out list is dropped here, however it got
// here and whatever else decided to send it, and checked again as each push is made (a fill of many
// chats can outlast a change of the list). A group is carried like any chat: its messages name who wrote them.
func (b *bridge) emit(ctx context.Context, items []pushItem, mirror bool) error {
	var cur wirePush
	chatIn := map[string]bool{}
	size := 0
	reset := func() {
		cur = wirePush{Account: wireAccount{ID: b.cfg.Account}, Mirror: mirror, Chats: []wireChat{}, Messages: []wireMessage{}}
		chatIn = map[string]bool{}
		size = 0
	}
	reset()
	flush := func() error {
		if len(cur.Messages) == 0 {
			reset()
			return nil
		}
		err := b.sendPush(ctx, cur)
		reset()
		return err
	}
	for _, it := range items {
		for _, m := range it.msgs {
			if b.isLeftOut(it.chat.ID) {
				b.count("left out", 1)
				break
			}
			wc := wireChatOf(it.chat)
			add := len(m.Text)*2 + 200
			newChat := !chatIn[it.chat.ID]
			if newChat {
				add += len(wc.Name)*2 + 200
			}
			if len(cur.Messages) >= maxMessagesPerPush || (newChat && len(cur.Chats) >= maxChatsPerPush) || size+add > maxBodyBytes {
				if err := flush(); err != nil {
					return err
				}
				newChat = true
			}
			if newChat {
				cur.Chats = append(cur.Chats, wc)
				chatIn[it.chat.ID] = true
			}
			cur.Messages = append(cur.Messages, m)
			size += add
		}
	}
	return flush()
}

// sendPush pushes one batch. The space down is waited out (a growing delay, the batch kept in
// memory); a batch the parser refuses is split to find what it refuses, and that one message is
// dropped and counted; the inbox holding another phone's account ends the bridge.
func (b *bridge) sendPush(ctx context.Context, p wirePush) error {
	delay := b.cfg.RetryMin
	for {
		res, err := b.d.Space.Push(ctx, p)
		if err == nil {
			b.spaceUp()
			b.noteResult(res)
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var se *SpaceError
		if errors.As(err, &se) && se.Refused() {
			return b.splitRefused(ctx, p, se)
		}
		if b.spaceFailed(err) {
			return errAccountMismatch
		}
		if !sleepCtx(ctx, delay) {
			return ctx.Err()
		}
		delay = min(delay*2, b.cfg.RetryMax)
	}
}

func (b *bridge) splitRefused(ctx context.Context, p wirePush, se *SpaceError) error {
	if len(p.Messages) > 1 {
		half := len(p.Messages) / 2
		for _, part := range [][]wireMessage{p.Messages[:half], p.Messages[half:]} {
			q := p
			q.Messages = part
			q.Chats = chatsOf(p.Chats, part)
			if err := b.sendPush(ctx, q); err != nil {
				return err
			}
		}
		return nil
	}
	b.count("refused by the space", len(p.Messages))
	b.out.Errorf("the space refused a message (%s); it is left out and counted\n", b.out.Say(errors.New(se.Detail)))
	return nil
}

// chatsOf keeps the chats a set of messages is in.
func chatsOf(chats []wireChat, msgs []wireMessage) []wireChat {
	want := map[string]bool{}
	for _, m := range msgs {
		want[m.ChatID] = true
	}
	out := []wireChat{}
	for _, c := range chats {
		if want[c.ID] {
			out = append(out, c)
		}
	}
	return out
}

func (b *bridge) noteResult(r pushResult) {
	b.count("stored", r.Stored)
	b.count("repeated", r.Repeated)
	b.count("left out by the space", r.LeftOut)
	if r.Groups > 0 {
		// Only a space from before groups answers this: it stored none of them, and they are read again (the space holds nothing of the group) when it is new and the bridge syncs.
		b.count("groups refused by the space", r.Groups)
		b.mu.Lock()
		b.groupsRefused += r.Groups
		b.groupsOwed = true
		b.mu.Unlock()
		b.out.Errorf("the space does not carry group texts yet: %d were refused and are read again once it does\n", r.Groups)
	}
	b.count("skipped by the space", r.Skipped)
	if len(r.LeftOutChats) > 0 {
		b.addLeftOut(r.LeftOutChats) // a bridge that missed the list learns it from the answer
	}
}

func (b *bridge) logTotals() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.counts) == 0 {
		return
	}
	names := make([]string, 0, len(b.counts))
	for k := range b.counts {
		names = append(names, k)
	}
	sort.Strings(names)
	line := ""
	for _, k := range names {
		line += fmt.Sprintf(" %s=%d", k, b.counts[k])
	}
	b.out.Printf("totals:%s\n", line)
}

// ---- fills the space asks for (Bring back) ----

func (b *bridge) fillWorker(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case id := <-b.fillQ:
			ok, reason := b.fill(ctx, id)
			if ctx.Err() != nil {
				return
			}
			b.mu.Lock()
			if j := b.fills[id]; j != nil {
				j.done, j.ok, j.reason = true, ok, reason
			}
			b.mu.Unlock()
			b.flushOutcomes(ctx)
		}
	}
}

// fill reads one chat's last days from the phone and pushes them as a read of its history.
func (b *bridge) fill(ctx context.Context, id string) (bool, string) {
	if b.isLeftOut(id) {
		return false, "LEFT_OUT"
	}
	b.mu.Lock()
	chat, ok := b.chats[id]
	b.mu.Unlock()
	if !ok {
		chats, err := b.phone.Chats(ctx, time.Time{})
		if err != nil {
			b.setOwed(id, b.now().Add(-b.cfg.Window), true)
			return false, readReason(err)
		}
		b.cacheChats(chats)
		b.mu.Lock()
		chat, ok = b.chats[id]
		b.mu.Unlock()
		if !ok {
			return false, "CONVERSATION_NOT_FOUND"
		}
	}
	since := b.now().Add(-b.cfg.Window)
	msgs, err := b.phone.Messages(ctx, chat, since)
	if err != nil {
		// The space will not offer this fill again once it is told it failed, and a live text in
		// the chat would move its newest past the history: the read is owed until it succeeds.
		b.setOwed(id, since, true)
		return false, readReason(err)
	}
	if err := b.emit(ctx, []pushItem{{chat, b.wireMessages(chat, msgs, since, false)}}, true); err != nil {
		b.setOwed(id, since, true)
		return false, "PUSH_FAILED"
	}
	b.clearOwed(id) // pushed: the Bring back is paid
	b.count("brought back chats", 1)
	return true, ""
}

func readReason(err error) string {
	if errors.Is(err, errPhoneSilent) {
		return "PHONE_NOT_ANSWERING"
	}
	return "READ_FAILED"
}

// ---- the live stream ----

func (b *bridge) handleEvent(ctx context.Context, ev PhoneEvent) {
	b.markHeard()
	// The connection is known good up to the last event that PROVES DELIVERY (a text, a conversation,
	// the browser active): not the library's chatter during an outage (a temporary error, a failed
	// ping), nor a replay of old texts, nor the events that say it came back.
	b.mu.Lock()
	lastGood := b.lastEvent
	if (ev.Kind == EvMessage && !ev.Old) || ev.Kind == EvChat || ev.Kind == EvActive {
		b.lastEvent = b.now()
	}
	b.mu.Unlock()
	switch ev.Kind {
	case EvPhoneBack, EvRecovered, EvOverflow, EvTaken:
		// Texts may have come in while the connection was not delivering them. They arrive later as
		// replays the bridge ignores, or not at all, and a live text in the same chat can move the
		// space's newest past them: so a gap opens from the last moment the connection was good,
		// and the catch-up reads every chat with a message since back to it.
		b.openGap(lastGood)
	}
	switch ev.Kind {
	case EvMessage:
		b.handleMessage(ctx, ev)
	case EvChat:
		if ev.Chat != nil {
			b.mu.Lock()
			b.chats[ev.Chat.ID] = *ev.Chat
			b.mu.Unlock()
			// the phone says nothing in this chat is unread: the owner read it on the phone (or answered in it)
			if !ev.Chat.Unread {
				b.notePhoneRead(ev.Chat.ID, ev.Chat.Last)
			}
		}
	case EvPhoneSilent:
		b.setState(statePhoneNotAnswers, b.now(), "")
	case EvPhoneBack, EvRecovered, EvOverflow:
		b.mu.Lock()
		if b.state == statePhoneNotAnswers && ev.Kind == EvPhoneBack {
			b.state, b.stateSince = stateCatchingUp, time.Time{}
		}
		b.mu.Unlock()
		b.requestSync()
	case EvTaken:
		b.setState(stateSessionTaken, time.Time{}, "")
		b.takeBackLater(ctx)
	case EvActive:
		b.mu.Lock()
		taken := b.state == stateSessionTaken
		if taken {
			b.state = stateCatchingUp
		}
		b.mu.Unlock()
		if taken {
			b.requestSync()
		}
	case EvTokenRefreshed:
		b.saveSession()
	case EvSignedOut:
		b.out.Errorf("SIGNED OUT: Google or the phone ended the bridge's sign-in (%s). Only the owner can sign in again.\n", ev.Reason)
		b.reportSignedOut(ctx, ev.Reason)
		b.finish(exitSignedOut)
	case EvFatal:
		b.out.Errorf("the connection failed for good (%s)\n", ev.Reason)
		b.finish(exitFailed)
	}
}

// handleMessage pushes one text the phone just told of.
func (b *bridge) handleMessage(ctx context.Context, ev PhoneEvent) {
	m := ev.Msg
	if m == nil {
		return
	}
	if ev.Old {
		b.count("replayed (left to the catch-up)", 1)
		return
	}
	if b.isLeftOut(m.ChatID) {
		b.count("left out", 1)
		return
	}
	b.mu.Lock()
	chat, ok := b.chats[m.ChatID]
	stale := b.now().Sub(b.lastRefresh) > 10*time.Second
	b.mu.Unlock()
	if !ok && stale {
		if chats, err := b.phone.Chats(ctx, b.now().Add(-48*time.Hour)); err == nil {
			b.cacheChats(chats)
			b.mu.Lock()
			chat, ok = b.chats[m.ChatID]
			b.mu.Unlock()
		}
	}
	if !ok {
		b.count("text of a chat not known yet (left to the catch-up)", 1)
		b.requestSync()
		return
	}
	wire := b.wireMessages(chat, []TextMsg{*m}, time.Time{}, true)
	if err := b.emit(ctx, []pushItem{{chat, wire}}, false); err != nil && ctx.Err() == nil {
		b.out.Errorf("a live text could not be pushed (%s)\n", b.out.Say(err))
		b.requestSync()
	}
}

// takeBackLater makes this bridge the active browser again, after a pause and no more than once in
// a while, so a person who opened Messages for web is not fought over every second.
func (b *bridge) takeBackLater(ctx context.Context) {
	b.mu.Lock()
	if b.takingBack {
		b.mu.Unlock()
		return
	}
	b.takingBack = true
	b.mu.Unlock()
	go func() {
		defer func() {
			b.mu.Lock()
			b.takingBack = false
			b.mu.Unlock()
		}()
		b.mu.Lock()
		wait := b.cfg.TakeBackAfter
		if gap := b.cfg.TakeBackGap - b.now().Sub(b.lastTakeBack); gap > wait {
			wait = gap
		}
		b.mu.Unlock()
		if !sleepCtx(ctx, wait) {
			return
		}
		if err := b.phone.TakeBackSession(ctx); err != nil {
			b.out.Errorf("%s\n", b.out.Say(err))
			return
		}
		b.mu.Lock()
		b.lastTakeBack = b.now()
		b.mu.Unlock()
		b.out.Printf("took the Messages for web session back\n")
	}()
}

// ---- status, silence, the session ----

// watchLoop reports a change of state to the space and ends the bridge when nothing has been heard
// from Google or the phone for too long, so a connection that is stuck is replaced by a new one.
func (b *bridge) watchLoop(ctx context.Context) {
	t := time.NewTicker(b.cfg.WorkEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		b.flushStatus(ctx)
		b.mu.Lock()
		quiet := b.now().Sub(b.heard)
		b.mu.Unlock()
		if quiet > b.cfg.Silence {
			b.out.Errorf("nothing was heard from Google or the phone for %s; restarting\n", quiet.Round(time.Second))
			b.finish(exitFailed)
			return
		}
	}
}

func (b *bridge) flushStatus(ctx context.Context) {
	b.mu.Lock()
	st, since, reason := b.state, b.stateSince, b.stateReason
	b.mu.Unlock()
	if st == "" || st == stateSignedOut {
		return
	}
	cur := struct{ state, since, reason string }{st, "", reason}
	if st == statePhoneNotAnswers {
		cur.since = isoTime(since)
	}
	b.mu.Lock()
	same := b.postedAny && b.posted == cur
	b.mu.Unlock()
	if same {
		return
	}
	s := wireStatus{Account: wireAccount{ID: b.cfg.Account}, State: st, Reason: reason}
	if st == statePhoneNotAnswers {
		s.Since = cur.since
	}
	if err := b.d.Space.Status(ctx, s); err != nil {
		return // tried again at the next tick
	}
	b.mu.Lock()
	b.posted, b.postedAny = cur, true
	b.mu.Unlock()
}

// reportSignedOut tells the space once that the sign-in ended, trying for a while if it is down.
func (b *bridge) reportSignedOut(ctx context.Context, reason string) {
	b.mu.Lock()
	b.state = stateSignedOut
	b.mu.Unlock()
	deadline := b.now().Add(b.cfg.SignedOutTry)
	wait := b.cfg.RetryMin
	if wait <= 0 {
		wait = time.Second
	}
	for {
		err := b.d.Space.Status(ctx, wireStatus{Account: wireAccount{ID: b.cfg.Account}, State: stateSignedOut, Reason: sanitizeReason(reason)})
		if err == nil || ctx.Err() != nil || b.now().After(deadline) {
			return
		}
		if !sleepCtx(ctx, wait) {
			return
		}
		wait = min(wait*2, 10*time.Second)
	}
}

func sanitizeReason(r string) string {
	out := make([]rune, 0, len(r))
	for _, c := range r {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '_', c == ' ', c == '(', c == ')', c == '.', c == ':', c == '-':
			out = append(out, c)
		}
	}
	if len(out) == 0 {
		return "UNKNOWN"
	}
	if len(out) > 120 {
		out = out[:120]
	}
	return string(out)
}

// probeLoop reads one conversation a minute: an answer, or the library's word that the phone did not
// answer, shows the connection to Google is alive; neither is heard when the connection is stuck.
func (b *bridge) probeLoop(ctx context.Context) {
	t := time.NewTicker(b.cfg.ProbeEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		pctx, cancel := context.WithTimeout(ctx, 90*time.Second)
		err := b.phone.Probe(pctx)
		cancel()
		if err == nil || errors.Is(err, errPhoneSilent) {
			b.markHeard()
		}
	}
}

func (b *bridge) saveLoop(ctx context.Context) {
	t := time.NewTicker(b.cfg.SaveEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			b.saveSession()
		}
	}
}

// saveSession stores the session when the library has changed it (a new token, rotated cookies).
func (b *bridge) saveSession() {
	cur, err := b.phone.Session()
	if err != nil {
		return
	}
	b.mu.Lock()
	same := bytes.Equal(cur, b.saved)
	b.mu.Unlock()
	if same {
		return
	}
	b.out.ProtectJSON(cur)
	if err := b.d.Store.Save(cur); err != nil {
		b.out.Errorf("the refreshed session could not be stored: %s\n", b.out.Say(err))
		return
	}
	b.mu.Lock()
	b.saved = append([]byte(nil), cur...)
	b.mu.Unlock()
}
