package main

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The bridge with a held connection to the space: it asks the space for work when the connection says to (a nudge, a connection made, the minute's net),
// does the work it always did, and reports what became of it right after, retrying on its own timer. Driven from outside as the other bridge tests are: a phone made from the recorded fixtures, a space that
// offers what each test says, and a fake socket that a test nudges. What this cannot show is the real socket through the space's door and Access: that is the hand test.

func (h *harness) works() int {
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	return len(h.space.works)
}

// heldBridge starts the bridge with a held connection whose minute is a long time (so only a nudge, a connection made or the old pace asks), and waits until it is up and has asked once.
func heldBridge(t *testing.T, tweak func(*harness)) (*harness, *fakeDialer) {
	t.Helper()
	h := newHarness(t)
	h.cfg.Push.Net = 30 * time.Second
	d := &fakeDialer{plan: alwaysOpens}
	h.dial = d.dial
	if tweak != nil {
		tweak(h)
	}
	h.start()
	h.live()
	eventually(t, "the held connection", func() bool { return d.conn(0) != nil })
	time.Sleep(150 * time.Millisecond) // the ask the connection made, and the catch-up, are done
	return h, d
}

func TestWithAHeldConnectionTheBridgeAsksWhenNudgedAndNotEveryFewSeconds(t *testing.T) {
	h, d := heldBridge(t, nil)
	defer h.stop()
	before := h.works()
	time.Sleep(300 * time.Millisecond) // thirty of the old heartbeats
	if got := h.works(); got != before {
		t.Fatalf("the bridge asked %d more times with nothing to say so", got-before)
	}
	d.conn(0).says(`{"t":"nudge"}`)
	eventually(t, "the ask after the nudge", func() bool { return h.works() == before+1 })
	time.Sleep(100 * time.Millisecond)
	if got := h.works(); got != before+1 {
		t.Errorf("one nudge made %d asks", got-before)
	}
}

func TestANudgeBringsWhatTheSpaceOwesAtOnceAndNothingBringsItBefore(t *testing.T) {
	h, d := heldBridge(t, nil)
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	time.Sleep(200 * time.Millisecond)
	if n := len(h.phone.marks()); n != 0 {
		t.Fatalf("the phone was asked %d times before any nudge", n)
	}
	d.conn(0).says(`{"t":"nudge"}`)
	eventually(t, "the outcome", h.readOutcomesCount(1))
	if got := h.markedChats(); len(got) != 1 || got[0] != person.Chat.ID+":49509" {
		t.Errorf("the phone was asked to mark %v", got)
	}
}

func TestTheMinuteNetFindsWhatNoNudgeToldOf(t *testing.T) {
	h, _ := heldBridge(t, func(h *harness) { h.cfg.Push.Net = 120 * time.Millisecond })
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	before := h.works()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the outcome, with no nudge", h.readOutcomesCount(1))
	time.Sleep(300 * time.Millisecond)
	if got := h.works() - before; got > 8 {
		t.Errorf("%d asks in 450 ms: that is the old heartbeat, not a minute's net", got)
	}
}

func TestWithTheSocketDownTheBridgeAsksEveryFewSecondsAsItAlwaysDid(t *testing.T) {
	h := newHarness(t)
	d := &fakeDialer{plan: func(int) (pushConn, error) { return nil, &SpaceError{Call: "socket", Status: 404} }}
	h.dial = d.dial
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the outcome with no nudge ever coming", h.readOutcomesCount(1))
	before := h.works()
	time.Sleep(200 * time.Millisecond)
	if got := h.works() - before; got < 3 {
		t.Errorf("only %d asks in 200 ms with the socket down: the old pace is every 30 ms here", got)
	}
	if !strings.Contains(h.out.all(), "could not connect to the space") {
		t.Error("the log does not say the socket could not be made")
	}
}

func TestAnAnswerThatHeldWorkIsFollowedByAnotherAskAtTheOldPaceWithoutAnyNudge(t *testing.T) {
	var calls atomic.Int32
	h, d := heldBridge(t, func(h *harness) {
		h.cfg.ReadRetry = 20 * time.Millisecond
		h.phone.markFn = func(Chat, string) (bool, error) {
			if calls.Add(1) <= 2 {
				return false, errPhoneSilent // the phone does not answer twice
			}
			return true, nil
		}
	})
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	d.conn(0).says(`{"t":"nudge"}`) // the one nudge
	eventually(t, "the outcome after the retries", h.readOutcomesCount(1))
	if n := len(h.phone.marks()); n != 3 {
		t.Errorf("the phone was asked %d times, want 3", n)
	}
}

func TestASpaceThatDoesNotAnswerIsAskedAgainAtTheOldPaceAndTheBridgeKeepsGoing(t *testing.T) {
	h, d := heldBridge(t, nil)
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.mu.Lock()
	h.space.workErrs = []error{&SpaceError{Call: "work", Status: 503}, &SpaceError{Call: "work", Status: 503}}
	h.space.mu.Unlock()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	d.conn(0).says(`{"t":"nudge"}`)
	eventually(t, "the outcome once the space answers", h.readOutcomesCount(1))
}

func TestAFileOwedWhileThePhoneIsSilentDoesNotKeepTheBridgeAskingAtTheOldPace(t *testing.T) {
	var pic recordedCase
	h, d := heldBridge(t, func(h *harness) {
		h.cfg.SyncRetry = 200 * time.Millisecond
		h.cfg.Window = 3000 * 24 * time.Hour
		pic = caseNamed(t, h.cases, "picture")
		h.phone.putFile(fileMessage(t, pic).File.Ref.MediaID, pngBytes)
		h.space.setNewest(pic.Chat.ID, pic.newest(), "x") // the handle must be found by reading the chat, which the phone does not answer
		h.phone.mu.Lock()
		h.phone.silentReads[pic.Chat.ID] = 1000
		h.phone.mu.Unlock()
	})
	defer h.stop()
	m := fileMessage(t, pic)
	before := h.works()
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	d.conn(0).says(`{"t":"nudge"}`)
	time.Sleep(900 * time.Millisecond) // thirty of the old paces
	if _, done := h.space.outcomeOf("media", pic.Chat.ID, m.ID); done || h.space.mediaCallCount() != 0 {
		t.Fatal("the file was copied or reported: the phone was not silent for it, so this shows nothing")
	}
	if got := h.works() - before; got > 6 {
		t.Errorf("%d asks in 900 ms with one file owed and the phone silent: that is the old pace all night, not the minute's net", got)
	}
}

func TestAReadMarkThePhoneDidNotAnswerIsTriedAgainWhenItsRetryComesDueWithNoNudge(t *testing.T) {
	var calls atomic.Int32
	h, d := heldBridge(t, func(h *harness) {
		h.cfg.Push.Poll = 50 * time.Millisecond // the minute (Net) stays long: only the bridge's own cue can bring the retry
		h.cfg.ReadRetry = 100 * time.Millisecond
		h.phone.markFn = func(Chat, string) (bool, error) {
			if calls.Add(1) == 1 {
				return false, errPhoneSilent
			}
			return true, nil
		}
	})
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	d.conn(0).says(`{"t":"nudge"}`) // the one nudge there will be
	eventually(t, "the mark made on the retry, which no nudge and no minute brought", h.readOutcomesCount(1))
	if n := len(h.phone.marks()); n != 2 {
		t.Errorf("the phone was asked %d times, want 2", n)
	}
}

func TestAFileTheBridgeFinishedCopyingAsksAgainOnceWithNoNudge(t *testing.T) {
	var pic recordedCase
	gate := make(chan struct{})
	h, d := heldBridge(t, func(h *harness) {
		h.cfg.Push.Poll = 50 * time.Millisecond
		h.cfg.Window = 3000 * 24 * time.Hour
		pic = caseNamed(t, h.cases, "picture")
		h.phone.putFile(fileMessage(t, pic).File.Ref.MediaID, pngBytes)
		h.space.setNewest(pic.Chat.ID, pic.newest(), "x")
		h.phone.mu.Lock()
		h.phone.downloadGate = gate
		h.phone.mu.Unlock()
	})
	defer h.stop()
	m := fileMessage(t, pic)
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	d.conn(0).says(`{"t":"nudge"}`)
	time.Sleep(400 * time.Millisecond) // the file is queued and its download waits; the asks that find it held are over
	held := h.works()
	time.Sleep(200 * time.Millisecond)
	if got := h.works(); got != held {
		t.Fatalf("%d asks while a file was only being held", got-held)
	}
	close(gate)
	eventually(t, "the file kept", func() bool { _, ok := h.space.keptFile(pic.Chat.ID, m.ID); return ok })
	eventually(t, "the ask after the copy", func() bool { return h.works() > held })
	time.Sleep(300 * time.Millisecond)
	if got := h.works() - held; got != 1 {
		t.Errorf("%d asks after the copy, want 1", got)
	}
}

func TestAnAnswerThatOffersAgainWhatTheBridgeAlreadyHoldsIsFollowedByTheNetAndNotByAnotherAsk(t *testing.T) {
	h, d := heldBridge(t, func(h *harness) {
		h.cfg.ReadRetry = 5 * time.Second // a mark the phone did not answer waits, so the space's offer of it again is not new work
		h.phone.markFn = func(Chat, string) (bool, error) { return false, errPhoneSilent }
	})
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	before := h.works()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	d.conn(0).says(`{"t":"nudge"}`)
	time.Sleep(600 * time.Millisecond)
	if got := h.works() - before; got > 4 {
		t.Errorf("%d asks in 600 ms for one mark that is waiting for the phone", got)
	}
}

func TestWhatThePhoneShowsReadIsToldRightAfterAndNotAtTheNextAsk(t *testing.T) {
	h, _ := heldBridge(t, func(h *harness) { h.cfg.Window = 3000 * 24 * time.Hour })
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	before := len(h.space.readsTold())
	later := person.Chat.Last.Add(5 * time.Minute)
	chat := person.Chat
	chat.Unread, chat.Last = false, later
	asks := h.works()
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &chat})
	eventually(t, "the read mark told", func() bool { return len(h.space.readsTold()) == before+1 })
	if got := h.works(); got != asks {
		t.Errorf("the bridge asked the space %d times to tell it: the telling needs no ask", got-asks)
	}
}

func TestOutcomesTheSpaceDidNotTakeAreToldAgainOnTheBridgesOwnTimerWithNoAskNeeded(t *testing.T) {
	// the old pace is long here, so an ask cannot be what tells the outcome again: only the bridge's own timer can
	h, d := heldBridge(t, func(h *harness) { h.cfg.Push.Poll = 30 * time.Second })
	defer h.stop()
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.mu.Lock()
	h.space.outcomeErrs = []error{&SpaceError{Call: "outcomes", Status: 503}, &SpaceError{Call: "outcomes", Status: 503}}
	h.space.mu.Unlock()
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	d.conn(0).says(`{"t":"nudge"}`)
	eventually(t, "the first ask", func() bool { return len(h.phone.marks()) == 1 })
	asks := h.works()
	eventually(t, "the outcome, told on the retry timer", h.readOutcomesCount(1))
	if got := h.works() - asks; got != 0 {
		t.Errorf("%d asks while an outcome was being told again", got)
	}
}

func TestTheLogCountsTheAsksByReasonAndNothingElseAboutThem(t *testing.T) {
	h, d := heldBridge(t, nil)
	d.conn(0).says(`{"t":"nudge"}`)
	time.Sleep(60 * time.Millisecond)
	d.conn(0).says(`{"t":"nudge"}`)
	time.Sleep(60 * time.Millisecond)
	h.stop()
	log := h.out.all()
	i := strings.Index(log, "asks of the space")
	if i < 0 {
		t.Fatalf("the log does not count the asks:\n%s", log)
	}
	line := log[i:]
	line = line[:strings.Index(line, "\n")]
	for _, want := range []string{"nudge=2", "reconnect=1"} {
		if !strings.Contains(line, want) {
			t.Errorf("%q is missing %q", line, want)
		}
	}
}

func TestStoppingClosesTheSocketAndTheBridgeEndsNormally(t *testing.T) {
	h, d := heldBridge(t, nil)
	if code := h.stop(); code != exitStopped {
		t.Errorf("the bridge ended with %d", code)
	}
	if !d.conn(0).isClosed() {
		t.Error("the socket was left open")
	}
}

func TestTheHeldConnectionIsOnUnlessTheEnvironmentSaysOffAndTheMinuteIsTheEnvironmentsToSet(t *testing.T) {
	get := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	base := map[string]string{"TEXTS_DOOR_URL": "https://space.example/agent/texts", "TEXTS_DOOR_CLIENT_ID": "id", "TEXTS_DOOR_CLIENT_SECRET": "secret"}
	with := func(k, v string) map[string]string {
		m := map[string]string{k: v}
		for bk, bv := range base {
			m[bk] = bv
		}
		return m
	}
	for value, want := range map[string]bool{"off": false, " OFF ": false, "Off": false, "on": true, "": true, "0": true, "false": true} {
		e, err := readBridgeEnv(get(with("TEXTS_PUSH", value)))
		if err != nil || e.Push != want {
			t.Errorf("TEXTS_PUSH=%q gives %v, %v", value, e.Push, err)
		}
		if !e.Files || !e.Reads {
			t.Errorf("TEXTS_PUSH=%q turned another switch off", value)
		}
	}
	e, err := readBridgeEnv(get(base))
	if err != nil || e.Net != time.Minute {
		t.Errorf("the net by default is %v, %v", e.Net, err)
	}
	if e, err := readBridgeEnv(get(with("BRIDGE_NET_MS", "90000"))); err != nil || e.Net != 90*time.Second {
		t.Errorf("BRIDGE_NET_MS=90000 gives %v, %v", e.Net, err)
	}
	for _, bad := range []string{"999", "soon", "-1"} {
		if _, err := readBridgeEnv(get(with("BRIDGE_NET_MS", bad))); err == nil || !strings.Contains(err.Error(), "BRIDGE_NET_MS") {
			t.Errorf("BRIDGE_NET_MS=%q gave %v", bad, err)
		}
	}
}
