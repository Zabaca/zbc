package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// The requests the bridge makes, written down as JSON files in testdata/wire, so that the space's
// test texts-bridge-wire.test.ts can run every one through the inbox's own
// parser (src/texts/wire.ts). The bridge restates the contract in Go; this is what keeps the
// restatement honest.
//
// The files are made by this test from the recorded fixtures, so they hold only invented words, names
// and numbers. The test checks that they are as it makes them; UPDATE_WIRE=1 writes them. It only ever
// writes the files named here and deletes nothing.

const wireDir = "testdata/wire"

// fixedNow is the clock of the scenario: a day after the newest recorded message, and still, so a
// request holds no time of the run.
func fixedNow(cases []recordedCase) func() time.Time {
	var newest time.Time
	for _, c := range cases {
		if n := c.newest(); n.After(newest) {
			newest = n
		}
	}
	at := newest.Add(24 * time.Hour)
	return func() time.Time { return at }
}

func (h *harness) body(call string, pred func([]byte) bool) []byte {
	h.t.Helper()
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	for _, r := range h.space.requests {
		if r.Call == call && pred(r.Body) {
			return r.Body
		}
	}
	h.t.Fatalf("no %s request of the kind wanted", call)
	return nil
}

func has(s string) func([]byte) bool {
	return func(b []byte) bool { return bytes.Contains(b, []byte(s)) }
}

func (h *harness) status(state string) []byte {
	return h.body("status", has(`"state":"`+state+`"`))
}

// extraChat is a recorded short-code conversation made into another kind of business sender, with
// the short code's messages under it.
func extraChat(t *testing.T, cases []recordedCase, kind gmproto.IdentifierType, number, convID string) (Chat, []TextMsg) {
	t.Helper()
	short := caseNamed(t, cases, "short-code")
	conv := withIdentifier(t, short.Conv, kind, number)
	conv.ConversationID = convID
	ch := chatFromConversation(conv)
	var msgs []TextMsg
	for _, m := range short.Texts {
		m.ChatID = ch.ID
		m.ID = convID + "-" + m.ID
		msgs = append(msgs, m)
	}
	return ch, msgs
}

func wireScenario(t *testing.T) map[string][]byte {
	t.Helper()
	files := map[string][]byte{}
	put := func(name string, body []byte) {
		var buf bytes.Buffer
		if err := json.Indent(&buf, body, "", "  "); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		buf.WriteByte('\n')
		files[name] = buf.Bytes()
	}

	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.Now = fixedNow(h.cases)
	named, namedMsgs := extraChat(t, h.cases, gmproto.IdentifierType_ALPHA_SHORT_NO_COUNTRY, "ExampleBank", "9001")
	biz, bizMsgs := extraChat(t, h.cases, gmproto.IdentifierType_BOT, "biz-chat-9", "9002")
	h.phone.add(named, namedMsgs)
	h.phone.add(biz, bizMsgs)
	person := caseNamed(t, h.cases, "read-with-reply")
	left := caseNamed(t, h.cases, "sms-one-to-one")
	h.space.setLeftOut(left.Chat.ID)
	h.phone.chatsDelay = 60 * time.Millisecond
	h.start()
	h.live()
	want := 0
	for _, c := range h.cases {
		if c.Name != left.Name {
			want += len(c.Texts)
		}
	}
	want += len(namedMsgs) + len(bizMsgs)
	eventually(t, "the fill", func() bool { return h.space.storedCount() == want })

	// a live text, one the owner sent, and a catch-up of a text the stream did not carry
	at := h.cfg.Now()
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "live-1", At: at, Text: "Running ten minutes late"}})
	eventually(t, "the live text", func() bool { return h.space.storedCount() == want+1 })
	missed := TextMsg{ChatID: person.Chat.ID, ID: "missed-1", At: at.Add(time.Minute), Text: "Your code is 000000"}
	h.phone.mu.Lock()
	h.phone.msgs[person.Chat.ID] = append(h.phone.msgs[person.Chat.ID], missed)
	for i := range h.phone.chats {
		if h.phone.chats[i].ID == person.Chat.ID {
			h.phone.chats[i].Last = missed.At
			h.phone.chats[i].Unread = true
		}
	}
	h.phone.mu.Unlock()
	h.space.setNewest(person.Chat.ID, at, "live-1")
	h.phone.send(PhoneEvent{Kind: EvRecovered})
	eventually(t, "the catch-up", func() bool { return h.space.storedCount() == want+2 })

	// a fill the space owes
	h.space.mu.Lock()
	h.space.leftOut = nil
	h.space.owed = []wireOwed{{Kind: "fill", ChatID: left.Chat.ID, Days: 30}, {Kind: "fill", ChatID: "c-gone", Days: 30}}
	h.space.mu.Unlock()
	eventually(t, "both outcomes", func() bool { h.space.mu.Lock(); defer h.space.mu.Unlock(); return len(h.space.outcomes) >= 2 })

	// the texts the owner sends from the space: into a chat, to a number the phone has not texted (the phone opens the conversation), and one the
	// bridge refuses because the chat is not one the phone has; and the phone's copy of the first, carrying the key it was sent under
	const keyChat, keyNumber, keyGone = "6f1c2f0e-7d4b-4c8e-9a52-0d3b1e5a7c90", "0b7a9d52-31c4-4f8e-8a6b-5e2d9c1f7a34", "c3d9e1a4-5b2f-4a77-b8c0-6d4e2f9a1b58"
	opened := person.Conv
	opened = proto.Clone(opened).(*gmproto.Conversation)
	opened.ConversationID = "9100"
	openedChat := chatFromConversation(opened)
	openedChat.Name, openedChat.Address = "+15555550199", "+15555550199"
	h.phone.sendFn = func(job SendJob) (SendResult, error) {
		if job.To != "" {
			return SendResult{Chat: &openedChat}, nil
		}
		return SendResult{}, nil
	}
	h.space.mu.Lock()
	h.space.owed = []wireOwed{
		{Kind: "send", MessageID: "d-1", Key: keyChat, Text: "Friday works for me.", ChatID: person.Chat.ID},
		{Kind: "send", MessageID: "d-2", Key: keyNumber, Text: "Hello, this is a new conversation.", To: "+15555550199"},
		{Kind: "send", MessageID: "d-3", Key: keyGone, Text: "Nobody has this chat.", ChatID: "c-gone"},
	}
	h.space.mu.Unlock()
	eventually(t, "the three send outcomes", func() bool { h.space.mu.Lock(); defer h.space.mu.Unlock(); return len(h.space.sendOutcomes()) >= 3 })
	held := h.space.storedCount()
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &TextMsg{ChatID: person.Chat.ID, ID: "echo-1", At: at.Add(2 * time.Minute), Out: true, Text: "Friday works for me.", Key: keyChat}})
	eventually(t, "the copy", func() bool { return h.space.storedCount() == held+1 })

	// the files: one the space asks for and the phone has, one the phone no longer has (the bridge says so), a send with a picture, and a chat the space asks to be read
	// again for its files (its messages with a file are pushed as history, and the chat is marked in a push of its own after them)
	pic := caseNamed(t, h.cases, "picture")
	var picMsg TextMsg
	for _, m := range pic.Texts {
		if m.File != nil {
			picMsg = m
		}
	}
	h.phone.putFile(picMsg.File.Ref.MediaID, []byte("\x89PNG\r\n\x1a\nthe picture"))
	sendPNG := append([]byte("\x89PNG\r\n\x1a\n"), []byte("a picture to send")...)
	h.space.mu.Lock()
	h.space.mediaRead = []string{pic.Chat.ID}
	h.space.owed = []wireOwed{
		{Kind: "media", ChatID: pic.Chat.ID, ID: picMsg.ID, MediaKind: "photo"},
		{Kind: "media", ChatID: pic.Chat.ID, ID: "m-gone", MediaKind: "voice"},
	}
	h.space.mu.Unlock()
	eventually(t, "the file, the file that is gone and the chat read again", func() bool {
		h.space.mu.Lock()
		defer h.space.mu.Unlock()
		kept := h.space.media[pic.Chat.ID+":"+picMsg.ID] != nil
		var gone bool
		for _, o := range h.space.outcomes {
			gone = gone || (o.Kind == "media" && o.ID == "m-gone")
		}
		return kept && gone && len(h.space.mediaRead) == 0
	})
	h.space.mu.Lock()
	h.space.picture, h.space.pictureType = sendPNG, "image/png"
	h.space.owed = []wireOwed{
		{Kind: "send", MessageID: "d-4", Key: "7e5c3b1a-2d4f-4a6b-8c9d-0e1f2a3b4c5d", Text: "Here it is.", ChatID: person.Chat.ID, Picture: &wirePicture{Type: "image/png", Size: len(sendPNG)}},
	}
	h.space.mu.Unlock()
	eventually(t, "the picture send", func() bool {
		h.space.mu.Lock()
		defer h.space.mu.Unlock()
		for _, o := range h.space.outcomes {
			if o.Kind == "send" && o.MessageID == "d-4" {
				return true
			}
		}
		return false
	})

	// read marks: the owner's opening of two chats, offered one after the other, the first the phone takes and the second it leaves alone because a newer text came
	h.space.offer(wireOwed{Kind: "read", ChatID: person.Chat.ID, UpTo: "49509"})
	eventually(t, "the read mark the phone took", func() bool { return len(h.space.readOutcomes()) >= 1 })
	h.phone.markFn = func(Chat, string) (bool, error) { return false, &ReadRefusedError{Reason: "NEWER_MESSAGE"} }
	h.space.offer(wireOwed{Kind: "read", ChatID: pic.Chat.ID, UpTo: "60505"})
	eventually(t, "the read mark the phone left alone", func() bool { return len(h.space.readOutcomes()) >= 2 })

	// the states
	h.phone.send(PhoneEvent{Kind: EvPhoneSilent})
	eventually(t, "phone-not-answering", func() bool { st, _ := h.space.lastStatus(); return st.State == statePhoneNotAnswers })
	h.phone.send(PhoneEvent{Kind: EvPhoneBack})
	eventually(t, "live again", func() bool { st, _ := h.space.lastStatus(); return st.State == stateLive })
	h.phone.send(PhoneEvent{Kind: EvTaken})
	eventually(t, "session-taken", func() bool { st, _ := h.space.lastStatus(); return st.State == stateSessionTaken })
	h.phone.send(PhoneEvent{Kind: EvSignedOut, Reason: "GOOGLE_LOGGED_OUT"})
	if code := h.waitExit(); code != exitSignedOut {
		t.Fatalf("exit %d", code)
	}

	put("work-newest.json", h.body("work", has(`"newest":true`)))
	put("work-heartbeat.json", h.body("work", func(b []byte) bool { return !bytes.Contains(b, []byte("newest")) }))
	put("push-fill.json", h.body("push", has(`"mirror":true`)))
	put("push-live.json", h.body("push", has(`"live-1"`)))
	put("push-catchup.json", h.body("push", has(`"missed-1"`)))
	put("push-bring-back.json", h.body("push", func(b []byte) bool {
		return bytes.Contains(b, []byte(`"mirror":true`)) && bytes.Contains(b, []byte(left.Chat.ID))
	}))
	put("outcomes-failed.json", h.body("outcomes", has(`"kind":"fill","chatId":"c-gone","ok":false`)))
	put("outcomes-ok.json", h.body("outcomes", has(`"kind":"fill","chatId":"`+left.Chat.ID+`","ok":true`)))
	put("outcomes-send-chat.json", h.body("outcomes", has(`"messageId":"d-1"`)))
	put("outcomes-send-number.json", h.body("outcomes", has(`"messageId":"d-2"`)))
	put("outcomes-send-refused.json", h.body("outcomes", has(`"messageId":"d-3"`)))
	put("push-send-copy.json", h.body("push", has(`"key":"`+keyChat+`"`)))
	put("outcomes-media.json", h.body("outcomes", has(`"kind":"media"`)))
	put("outcomes-read.json", h.body("outcomes", has(`"kind":"read","chatId":"`+person.Chat.ID+`","ok":true`)))
	put("outcomes-read-refused.json", h.body("outcomes", has(`"kind":"read","chatId":"`+pic.Chat.ID+`","ok":false`)))
	put("events-reads.json", h.body("events", has(`"reads"`)))
	put("outcomes-send-picture.json", h.body("outcomes", has(`"messageId":"d-4"`)))
	put("push-media-read.json", h.body("push", has(`"mediaRead"`)))
	for _, s := range []string{stateCatchingUp, stateLive, statePhoneNotAnswers, stateSessionTaken, stateSignedOut} {
		put("status-"+s+".json", h.status(s))
	}

	put("push-group.json", h.body("push", func(b []byte) bool {
		return bytes.Contains(b, []byte(`"kind":"group"`)) && bytes.Contains(b, []byte(`"mirror":true`))
	}))
	return files
}

func TestTheRequestsTheBridgeMakesAreTheOnesTheInboxParserIsRunOver(t *testing.T) {
	files := wireScenario(t)
	update := os.Getenv("UPDATE_WIRE") == "1"
	if update {
		if err := os.MkdirAll(wireDir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, name := range names {
		path := filepath.Join(wireDir, name)
		if update {
			if err := os.WriteFile(path, files[name], 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		have, err := os.ReadFile(path)
		if err != nil {
			t.Errorf("%s is missing: run `UPDATE_WIRE=1 go test -run TestTheRequestsTheBridgeMakes .` and commit the files", name)
			continue
		}
		if !bytes.Equal(have, files[name]) {
			t.Errorf("%s is not what the bridge sends now: run `UPDATE_WIRE=1 go test -run TestTheRequestsTheBridgeMakes .` and commit the files", name)
		}
	}
	// every file in the folder is one this test makes: a stale one would be run through the parser for nothing
	entries, _ := os.ReadDir(wireDir)
	for _, e := range entries {
		if _, ok := files[e.Name()]; !ok && !update {
			t.Errorf("testdata/wire/%s is not made by the scenario any more: delete it", e.Name())
		}
	}
}

// A fill is cut into pushes under the wire's bounds, so the inbox never has to refuse one.
func TestAFillIsCutIntoPushesUnderTheWiresBounds(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	phone := newFakePhone(nil)
	now := h.cfg.Now()
	total := 0
	for i := 0; i < 230; i++ { // more chats than a push may describe
		ch := person.Chat
		ch.PhoneID = "bulk" + string(rune('a'+i%26)) + string(rune('a'+i/26))
		ch.ID = bridgeID(ch.PhoneID)
		ch.Last = now.Add(-time.Duration(i) * time.Minute)
		var msgs []TextMsg
		for j := 0; j < 3; j++ {
			msgs = append(msgs, TextMsg{ChatID: ch.ID, ID: "m" + string(rune('a'+j)), At: ch.Last.Add(-time.Duration(j) * time.Second), Text: "words"})
			total++
		}
		phone.add(ch, msgs)
	}
	big := person.Chat // one chat with more messages than a push may hold
	big.PhoneID, big.ID, big.Last = "big", "big", now
	var bigMsgs []TextMsg
	for j := 0; j < 1200; j++ {
		bigMsgs = append(bigMsgs, TextMsg{ChatID: "big", ID: "b" + string(rune('a'+j%26)) + string(rune('a'+(j/26)%26)) + string(rune('a'+j/676)), At: now.Add(-time.Duration(j) * time.Second), Text: "bulk words"})
		total++
	}
	phone.add(big, bigMsgs)
	h.phone, h.gw = phone, &fakePhoneGateway{phone: phone}
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "every message", func() bool { return h.space.storedCount() == total })
	for _, p := range h.space.pushed() {
		if len(p.Messages) > maxMessagesPerPush || len(p.Chats) > maxChatsPerPush {
			t.Errorf("a push of %d messages in %d chats", len(p.Messages), len(p.Chats))
		}
		in := map[string]bool{}
		for _, c := range p.Chats {
			in[c.ID] = true
		}
		for _, m := range p.Messages {
			if !in[m.ChatID] {
				t.Fatal("a message in a push that does not describe its chat")
			}
		}
	}
}
