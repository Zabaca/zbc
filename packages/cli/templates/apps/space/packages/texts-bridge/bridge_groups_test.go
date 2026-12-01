package main

import (
	"strings"
	"testing"
	"time"
)

// Groups. A bridge from before groups held every group back (read from nowhere, pushed nowhere); the space holds nothing of them. The first run of
// this one fills them back the way it filled every one-to-one chat, and a group is carried like any chat from then on.

func TestTheGroupsHeldBackBeforeAreFilledBackOnTheFirstRunAndNothingElseIsRead(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	var groups []recordedCase
	for _, c := range h.cases {
		if c.Chat.Kind == kindGroup {
			groups = append(groups, c)
			continue
		}
		// the space already holds every one-to-one chat up to its newest message, as it did after the earlier version's first fill
		h.space.setNewest(c.Chat.ID, c.Chat.Last.Truncate(time.Millisecond), "held")
	}
	if len(groups) == 0 {
		t.Fatal("the recording holds no group")
	}
	h.start()
	defer h.stop()
	h.live()
	want := 0
	for _, g := range groups {
		want += len(g.Texts)
	}
	eventually(t, "every text of every group", func() bool { return h.space.storedCount() == want })

	read := map[string]bool{}
	for _, id := range h.phone.readChats() {
		read[id] = true
	}
	for _, c := range h.cases {
		isGroup := c.Chat.Kind == kindGroup
		if read[c.Chat.ID] != isGroup {
			t.Errorf("%s (group=%v): read=%v", c.Name, isGroup, read[c.Chat.ID])
		}
	}
	// a group the space holds nothing of is a first fill: history only, read as the phone has it, and it reopens nothing
	for _, p := range h.space.pushed() {
		if !p.Mirror {
			t.Error("a group's first fill must be pushed as history (mirror)")
		}
		for _, c := range p.Chats {
			if c.Kind != kindGroup {
				t.Errorf("a chat of kind %s was pushed: only the groups were missing", c.Kind)
			}
		}
	}
	for _, g := range groups {
		for _, m := range h.space.storedIn(g.Chat.ID) {
			if m.Out && m.Sender != nil {
				t.Errorf("%s: the owner's own text names a sender", g.Name)
			}
		}
	}
}

func TestAGroupTextInTheLiveStreamIsPushedWithWhoWroteIt(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	group := caseNamed(t, h.cases, "rcs-group")
	h.start()
	defer h.stop()
	h.live()
	now := h.cfg.Now()
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: group.Chat.ID, ID: "live-g", At: now, Text: "Anyone free?", Sender: &Sender{Address: "+15555550124", Name: "Eli Park"}}})
	eventually(t, "the live text", func() bool {
		for _, m := range h.space.storedIn(group.Chat.ID) {
			if m.ID == "live-g" {
				return true
			}
		}
		return false
	})
	for _, m := range h.space.storedIn(group.Chat.ID) {
		if m.ID != "live-g" {
			continue
		}
		if m.Sender == nil || m.Sender.Address != "+15555550124" || m.Sender.Name != "Eli Park" || m.Read {
			t.Errorf("the live group text is %+v", m)
		}
	}
}

// A space from before groups refuses their texts and counts them in its answer: the bridge says so, once the answer is read, so the log says why a group is missing.
func TestASpaceThatRefusesGroupsIsSaidSoInTheLog(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.space.refuse = nil
	h.space.groupsRefused = true
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the line", func() bool { return strings.Contains(h.out.all(), "does not carry group texts yet") })
}

// The space is applied after the bridge has already run against the old one: the groups it refused are read again on their own (no restart, no event), so
// they are there once the space carries them. Before this, a pass that was refused its groups counted as complete and nothing asked for another.
func TestTheGroupsAnOldSpaceRefusedAreReadAgainOnceTheSpaceCarriesThem(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.space.refuse = nil
	var groupTexts int
	for _, c := range h.cases {
		if c.Chat.Kind == kindGroup {
			groupTexts += len(c.Texts)
			continue
		}
		h.space.setNewest(c.Chat.ID, c.Chat.Last.Truncate(time.Millisecond), "held")
	}
	if groupTexts == 0 {
		t.Fatal("the recording holds no group")
	}
	h.space.setGroupsRefused(true)
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the refusal in the log", func() bool { return strings.Contains(h.out.all(), "does not carry group texts yet") })
	if got := h.space.storedCount(); got != 0 {
		t.Fatalf("an old space stored %d texts", got)
	}
	h.space.setGroupsRefused(false) // the space is applied
	eventually(t, "every text of every group, with nothing else asked of the bridge", func() bool { return h.space.storedCount() == groupTexts })
}
