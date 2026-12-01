package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// What is still owed to the space: a read that failed, a gap in the connection, a Bring back that did
// not go through. The space's "newest held per chat" moves forward with every live text, so a text
// that was missed and then a newer live text in the same chat would leave the missed one below the
// space's mark: the bridge remembers what it owes and reads back to the older of the two.

// upToDateExcept tells the space it already holds the newest message of every chat but one, so a
// catch-up has nothing to read but that one.
func (h *harness) upToDateExcept(skip string) {
	for _, c := range h.cases {
		if c.Chat.ID != skip {
			h.space.setNewest(c.Chat.ID, c.Chat.Last.Truncate(time.Millisecond), "held")
		}
	}
}

// addMessage puts a message on the phone, as the phone has it, and moves the chat's last activity to it.
func (h *harness) addMessage(chatID string, m TextMsg) {
	h.phone.mu.Lock()
	defer h.phone.mu.Unlock()
	h.phone.msgs[chatID] = append(h.phone.msgs[chatID], m)
	for i := range h.phone.chats {
		if h.phone.chats[i].ID == chatID && m.At.After(h.phone.chats[i].Last) {
			h.phone.chats[i].Last = m.At
		}
	}
}

func (h *harness) hasStored(chatID, msgID string) bool {
	for _, m := range h.space.storedIn(chatID) {
		if m.ID == msgID {
			return true
		}
	}
	return false
}

func TestATextMissedWhileTheBridgeWasAwayIsStillReadWhenItsChatsReadFailedOnceAndALiveTextLanded(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.SyncRetry = 300 * time.Millisecond // the live text lands before the second try
	c := caseNamed(t, h.cases, "read-with-reply")
	// the space holds everything of the chat up to the fixture's newest; A came in after, while the bridge was away
	missedA := TextMsg{ChatID: c.Chat.ID, ID: "missed-A", At: h.cfg.Now().Add(-2 * time.Minute), Text: "the text that was missed"}
	liveB := TextMsg{ChatID: c.Chat.ID, ID: "live-B", At: h.cfg.Now().Add(-time.Minute), Text: "the text that arrived live"}
	h.addMessage(c.Chat.ID, missedA)
	h.addMessage(c.Chat.ID, liveB)
	h.upToDateExcept(c.Chat.ID)
	h.space.setNewest(c.Chat.ID, c.newest(), "held")
	h.phone.failReads[c.Chat.ID] = 1
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the read of the chat to fail", func() bool {
		h.phone.mu.Lock()
		defer h.phone.mu.Unlock()
		return h.phone.failReads[c.Chat.ID] == 0
	})
	// the live text lands and moves the space's newest past the missed one
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the live text", func() bool { return h.hasStored(c.Chat.ID, "live-B") })
	eventually(t, "the missed text to be read back anyway", func() bool { return h.hasStored(c.Chat.ID, "missed-A") })
	if !strings.Contains(h.out.all(), "1 reads failed") {
		t.Error("the failed read was not logged")
	}
}

func TestATextTheLibraryReplayedAsOldIsStillReadWhenANewerLiveTextInItsChatLandsFirst(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.space.newestDelay = 120 * time.Millisecond // the resync's snapshot of what the space holds is taken after the live text
	c := caseNamed(t, h.cases, "read-with-reply")
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(c.Chat.ID)) == len(c.Texts) })
	gapA := TextMsg{ChatID: c.Chat.ID, ID: "gap-A", At: h.cfg.Now().Add(-2 * time.Minute), Text: "arrived while the connection was down"}
	liveB := TextMsg{ChatID: c.Chat.ID, ID: "live-B", At: h.cfg.Now(), Text: "arrived after it came back"}
	h.addMessage(c.Chat.ID, gapA)
	h.addMessage(c.Chat.ID, liveB)
	// the connection comes back; the library replays the missed text as old, then the live one arrives
	h.phone.send(PhoneEvent{Kind: EvRecovered})
	h.phone.send(PhoneEvent{Kind: EvMessage, Old: true, Msg: &gapA})
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the live text", func() bool { return h.hasStored(c.Chat.ID, "live-B") })
	eventually(t, "the text that was replayed as old", func() bool { return h.hasStored(c.Chat.ID, "gap-A") })
}

func TestAGapThatTheCatchUpCouldNotCoverIsOwedAgain(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	c := caseNamed(t, h.cases, "read-with-reply")
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(c.Chat.ID)) == len(c.Texts) })
	missed := TextMsg{ChatID: c.Chat.ID, ID: "gap-A", At: h.cfg.Now().Add(-time.Minute), Text: "arrived while the connection was down"}
	h.addMessage(c.Chat.ID, missed)
	// the phone does not list its conversations when the first resync asks, and does when a later one does
	h.phone.mu.Lock()
	h.phone.chatsErr = errors.New("listing conversations failed (HTTP 503)")
	h.phone.mu.Unlock()
	h.phone.send(PhoneEvent{Kind: EvRecovered})
	eventually(t, "the failed listing", func() bool { return strings.Contains(h.out.all(), "reading the phone failed") })
	h.space.setNewest(c.Chat.ID, h.cfg.Now(), "newer-live-text") // a live text meanwhile moved the space's mark past it
	h.phone.mu.Lock()
	h.phone.chatsErr = nil
	h.phone.mu.Unlock()
	eventually(t, "the text the failed catch-up owed", func() bool { return h.hasStored(c.Chat.ID, "gap-A") })
}

func TestABringBackThatFailedIsReadAgainEvenAfterALiveTextInThatChat(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.SyncRetry = 300 * time.Millisecond
	p := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.setLeftOut(p.Chat.ID)
	h.phone.failReads[p.Chat.ID] = 1
	h.start()
	defer h.stop()
	h.live()
	// the owner brings the chat back: the space owes a fill, and the phone fails the read
	h.space.mu.Lock()
	h.space.leftOut = nil
	h.space.owed = []wireOwed{{Kind: "fill", ChatID: p.Chat.ID, Days: 30}}
	h.space.mu.Unlock()
	eventually(t, "the failed outcome", func() bool {
		h.space.mu.Lock()
		defer h.space.mu.Unlock()
		for _, o := range h.space.outcomes {
			if o.ChatID == p.Chat.ID && !o.OK && o.Reason == "READ_FAILED" {
				return true
			}
		}
		return false
	})
	// a live text lands in the chat before the second try
	liveB := TextMsg{ChatID: p.Chat.ID, ID: "live-B", At: h.cfg.Now(), Text: "a text after the Bring back"}
	h.addMessage(p.Chat.ID, liveB)
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the chat's whole history, and the live text", func() bool {
		return len(h.space.storedIn(p.Chat.ID)) == len(p.Texts)+1
	})
}

func TestNothingIsOwedOfAChatHeLeftOutAndNoRetryLoopsForIt(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	p := caseNamed(t, h.cases, "rcs-one-to-one")
	b := newBridge(bridgeDeps{Out: h.out.Out, Space: h.space, Store: h.store, Cfg: h.cfg})
	b.setOwed(p.Chat.ID, h.cfg.Now(), true)
	b.setLeftOut([]string{p.Chat.ID})
	b.phone = h.phone
	if _, _, err := b.catchUp(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if b.hasOwedReads() {
		t.Error("a read is still owed of a chat that is left out")
	}
}

func TestNoDataReceivedFromTheLibraryAsksForAResyncAsUpstreamDoes(t *testing.T) {
	p := &gmPhone{q: newEventQueue()}
	defer p.q.close()
	p.handle(&events.NoDataReceived{})
	select {
	case ev := <-p.q.out:
		if ev.Kind != EvRecovered {
			t.Errorf("kind %v", ev.Kind)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no event")
	}
}

func TestTheSpamFolderIsListedLikeTheInboxAndTheArchive(t *testing.T) {
	want := []gmproto.ListConversationsRequest_Folder{
		gmproto.ListConversationsRequest_INBOX,
		gmproto.ListConversationsRequest_ARCHIVE,
		gmproto.ListConversationsRequest_SPAM_BLOCKED,
	}
	if len(bridgeFolders) != len(want) {
		t.Fatalf("folders %v", bridgeFolders)
	}
	for i := range want {
		if bridgeFolders[i] != want[i] {
			t.Errorf("folder %d is %v", i, bridgeFolders[i])
		}
	}
	// a chat of the spam folder has no mark of its own on the wire: it is a chat like any other, so its
	// history is read by the same fill and catch-up and its live texts are pushed by the same stream
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	spam := caseNamed(t, h.cases, "picture")
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "its history", func() bool { return len(h.space.storedIn(spam.Chat.ID)) == len(spam.Texts) })
	live := TextMsg{ChatID: spam.Chat.ID, ID: "live-spam", At: h.cfg.Now(), Text: "a text of a chat the phone filed as spam"}
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &live})
	eventually(t, "its live text", func() bool { return h.hasStored(spam.Chat.ID, "live-spam") })
}
