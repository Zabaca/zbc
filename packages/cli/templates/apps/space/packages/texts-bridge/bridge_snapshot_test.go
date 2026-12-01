package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

// The marks a pass is made against are kept until a pass completes in full, a mark is never let go
// before the push that carries what it stood for, and the retry of a pass that did not complete
// backs off. These are the paths by which a missed text was once lost to a newer live one in its chat.

// A chat is read back OK, then another chat's read times out because the phone does not answer: the
// pass is discarded, and the retry is made against the same marks, not against a fresh answer in which
// a live text has already moved the chat's mark past the missed one.
func TestAReadThatSucceededIsNotLetGoOfWhenALaterChatsReadGetsNoAnswerFromThePhone(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.SyncRetry = 300 * time.Millisecond
	h.cfg.SyncRetryMax = 2 * time.Second
	c := caseNamed(t, h.cases, "read-with-reply")
	d := caseNamed(t, h.cases, "sms-one-to-one")
	missedA := TextMsg{ChatID: c.Chat.ID, ID: "missed-A", At: h.cfg.Now().Add(-2 * time.Minute), Text: "the text that was missed"}
	liveB := TextMsg{ChatID: c.Chat.ID, ID: "live-B", At: h.cfg.Now().Add(-time.Minute), Text: "the text that arrived live"}
	h.addMessage(c.Chat.ID, missedA)
	h.addMessage(c.Chat.ID, liveB)
	h.upToDateExcept(c.Chat.ID)
	h.space.setNewest(c.Chat.ID, c.newest(), "held")
	h.phone.failReads[c.Chat.ID] = 1 // the first pass: C's read fails
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the first read of C to fail", func() bool {
		h.phone.mu.Lock()
		defer h.phone.mu.Unlock()
		return h.phone.failReads[c.Chat.ID] == 0
	})
	// a text arrives in D that the bridge has not read, and the phone will not answer the read of it once
	missedD := TextMsg{ChatID: d.Chat.ID, ID: "missed-D", At: h.cfg.Now().Add(-30 * time.Minute), Text: "a text of another chat"}
	h.addMessage(d.Chat.ID, missedD)
	h.phone.mu.Lock()
	h.phone.silentReads[d.Chat.ID] = 1
	h.phone.mu.Unlock()
	// the live text lands in C and moves the space's mark past A
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the live text", func() bool { return h.hasStored(c.Chat.ID, "live-B") })
	// the second pass reads C back to A and then gets no answer for D: it is discarded as a whole
	eventually(t, "D's read to get no answer", func() bool {
		h.phone.mu.Lock()
		defer h.phone.mu.Unlock()
		return h.phone.silentReads[d.Chat.ID] == 0
	})
	eventually(t, "the text C was owed", func() bool { return h.hasStored(c.Chat.ID, "missed-A") })
	eventually(t, "the text of D", func() bool { return h.hasStored(d.Chat.ID, "missed-D") })
}

// The first pass cannot list the phone at all, a live text lands in the chat meanwhile, and the retry
// is made against the marks the first pass had, not against the space's answer that now holds the live text.
func TestAFailedFirstPassIsRetriedAgainstTheMarksItBeganWith(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.SyncRetry = 300 * time.Millisecond
	h.cfg.SyncRetryMax = 2 * time.Second
	c := caseNamed(t, h.cases, "read-with-reply")
	// the pod was down: A came in while it was, and is the text the space does not hold
	missedA := TextMsg{ChatID: c.Chat.ID, ID: "missed-A", At: h.cfg.Now().Add(-90 * time.Minute), Text: "a text from while the pod was down"}
	liveB := TextMsg{ChatID: c.Chat.ID, ID: "live-B", At: h.cfg.Now(), Text: "a text that arrives live"}
	h.addMessage(c.Chat.ID, missedA)
	h.addMessage(c.Chat.ID, liveB)
	h.upToDateExcept(c.Chat.ID)
	h.space.setNewest(c.Chat.ID, c.newest(), "held")
	h.phone.mu.Lock()
	h.phone.chatsErr = errors.New("listing conversations failed (HTTP 503)")
	h.phone.mu.Unlock()
	h.start()
	defer h.stop()
	eventually(t, "the first pass to fail", func() bool { return h.out.all() != "" && containsWords(h.out.all(), "reading the phone failed") })
	chat := c.Chat
	h.phone.send(PhoneEvent{Kind: EvChat, Chat: &chat})
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the live text", func() bool { return h.hasStored(c.Chat.ID, "live-B") })
	h.phone.mu.Lock()
	h.phone.chatsErr = nil
	h.phone.mu.Unlock()
	eventually(t, "the text from while the pod was down", func() bool { return h.hasStored(c.Chat.ID, "missed-A") })
}

// An owed Bring back is paid only by the push that carries it: a pass that read the chat and then got no
// answer for another discards what it read, and the chat is still owed.
func TestAnOwedReadIsNotClearedByAReadWhoseCarryingPassFailed(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	c := caseNamed(t, h.cases, "rcs-one-to-one") // listed before D
	d := caseNamed(t, h.cases, "sms-one-to-one")
	if !c.Chat.Last.After(d.Chat.Last) {
		t.Fatal("the recording's chats are not in the order the test needs")
	}
	h.phone.silentReads[d.Chat.ID] = 1
	b := newBridge(bridgeDeps{Out: h.out.Out, Space: h.space, Store: h.store, Cfg: h.cfg})
	b.phone = h.phone
	b.setOwed(c.Chat.ID, h.cfg.Now().Add(-time.Hour), true)
	if _, _, err := b.catchUp(context.Background(), nil); !errors.Is(err, errPhoneSilent) {
		t.Fatalf("%v", err)
	}
	if _, owing := b.owedFor(c.Chat.ID); !owing {
		t.Fatal("the owed read was cleared by a pass whose push never happened")
	}
	// the next pass reads and pushes it, and then it is paid
	if _, done, err := b.catchUp(context.Background(), nil); err != nil || done[c.Chat.ID].IsZero() {
		t.Fatalf("%v %v", done, err)
	}
	if _, owing := b.owedFor(c.Chat.ID); owing {
		t.Error("the owed read was not cleared by the push that carried it")
	}
}

func containsWords(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

// A chat whose read always fails, not for want of an answer, is retried with a growing wait, and the
// Texts card does not flip between catching-up and live for it.
func TestAChatThatCannotBeReadIsRetriedWithABackoffAndTheCardStaysLive(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.SyncRetry = 20 * time.Millisecond
	h.cfg.SyncRetryMax = 160 * time.Millisecond
	c := caseNamed(t, h.cases, "read-with-reply")
	h.addMessage(c.Chat.ID, TextMsg{ChatID: c.Chat.ID, ID: "unreadable-A", At: h.cfg.Now().Add(-time.Minute), Text: "words"})
	h.upToDateExcept(c.Chat.ID)
	h.space.setNewest(c.Chat.ID, c.newest(), "held")
	h.phone.mu.Lock()
	h.phone.failReads[c.Chat.ID] = 100000
	h.phone.mu.Unlock()
	h.start()
	h.live()
	time.Sleep(700 * time.Millisecond)
	h.stop()
	h.phone.mu.Lock()
	times := append([]time.Time(nil), h.phone.readTimes[c.Chat.ID]...)
	h.phone.mu.Unlock()
	// delays of 20, 40, 80, 160 ms and then 160: about 8 reads in 700 ms (35 without a backoff)
	if len(times) < 3 || len(times) > 14 {
		t.Fatalf("%d reads in 700 ms", len(times))
	}
	if len(times) > 4 {
		first, last := times[1].Sub(times[0]), times[len(times)-1].Sub(times[len(times)-2])
		if last < 2*first {
			t.Errorf("the wait did not grow: %v then %v", first, last)
		}
	}
	states := h.space.statesSeen()
	sawLive := false
	for _, s := range states {
		if s == stateLive {
			sawLive = true
		} else if sawLive && s == stateCatchingUp {
			t.Fatalf("the card went back to catching-up for a retry: %v", states)
		}
	}
}

// The connection is known good up to the last event that proves delivery: the library's chatter during
// an outage, and a replay of old texts, do not move it, so a gap opened by the recovery reaches back to
// the outage's start.
func TestTheGapStartsAtTheLastDeliveryNotAtTheLibrarysChatterDuringTheOutage(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	start := h.cfg.Now()
	now := start
	h.cfg.Now = func() time.Time { return now }
	b := newBridge(bridgeDeps{Out: h.out.Out, Space: h.space, Store: h.store, Cfg: h.cfg})
	b.cancel = func() {}
	b.lastEvent = start
	ctx := context.Background()

	now = start.Add(30 * time.Minute)
	b.handleEvent(ctx, PhoneEvent{Kind: EvOther})
	b.handleEvent(ctx, PhoneEvent{Kind: EvMessage, Old: true, Msg: &TextMsg{ChatID: "x", ID: "old"}})
	now = start.Add(50 * time.Minute)
	b.handleEvent(ctx, PhoneEvent{Kind: EvOther})
	if !b.lastEvent.Equal(start) {
		t.Fatalf("the library's chatter or a replay moved the last good moment to %v", b.lastEvent.Sub(start))
	}
	b.handleEvent(ctx, PhoneEvent{Kind: EvRecovered})
	if want := start.Add(-gapMargin); !b.gapFrom.Equal(want) {
		t.Errorf("the gap starts %v from the last delivery, not %v before it", b.gapFrom.Sub(start), gapMargin)
	}
	// a delivery does move it
	now = start.Add(time.Hour)
	b.handleEvent(ctx, PhoneEvent{Kind: EvChat, Chat: &Chat{ID: "x"}})
	if !b.lastEvent.Equal(now) {
		t.Error("a conversation event did not move the last good moment")
	}
}

func TestMergingSnapshotsKeepsTheEarlierMarkAndNeverGainsAChat(t *testing.T) {
	old := map[string]wireNewest{
		"a": {ID: "1", At: "2026-01-01T10:00:00.000Z"},
		"b": {ID: "2", At: "2026-01-01T10:00:00.000Z"},
		"c": {ID: "3", At: "2026-01-01T10:00:00.000Z"},
	}
	fresh := map[string]wireNewest{
		"a": {ID: "9", At: "2026-01-01T12:00:00.000Z"}, // a live text moved it on: the old mark stays
		"b": {ID: "8", At: "2026-01-01T09:00:00.000Z"}, // earlier than the old one: it wins
		"d": {ID: "7", At: "2026-01-01T12:00:00.000Z"}, // the old one did not have the chat: it stays lacking
	}
	got := mergeSnapshots(old, fresh)
	if len(got) != 2 || got["a"].ID != "1" || got["b"].ID != "8" {
		t.Errorf("%+v", got)
	}
	if _, ok := got["c"]; ok {
		t.Error("a chat the space no longer names kept a mark")
	}
	if _, ok := got["d"]; ok {
		t.Error("a chat the first snapshot lacked gained a mark")
	}
	// what a failed pass did finish moves only that chat's mark
	adv := advanceDone(old, map[string]time.Time{"a": time.Date(2026, 1, 1, 11, 0, 0, 0, time.UTC)})
	if adv["a"].At != "2026-01-01T11:00:00.000Z" || adv["b"].At != old["b"].At {
		t.Errorf("%+v", adv)
	}
}
