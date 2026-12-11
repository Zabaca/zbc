package main

import (
	"bytes"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// Pictures and voice notes. The bridge is driven from outside as the others are: a phone made from the recorded fixtures (whose messages
// carry the library's own file parts: a png, a gif and a wav), a space that asks for files and keeps what it is brought, and the bridge between
// them. What these cannot show is Google: that a download returns the whole file, that one upload and one send carry a picture, and which types the
// phone declares. Those are the hand test.

var (
	pngBytes = append([]byte("\x89PNG\r\n\x1a\n"), []byte("a picture the phone holds")...)
	jpgBytes = append([]byte("\xff\xd8\xff\xe0"), []byte("a photo")...)
)

// fileMessage is the recorded message of a case that carries a file, as the bridge maps it.
func fileMessage(t *testing.T, c recordedCase) TextMsg {
	t.Helper()
	for _, m := range c.Texts {
		if m.File != nil {
			return m
		}
	}
	t.Fatalf("the recorded case %s has no message with a file", c.Name)
	return TextMsg{}
}

func (s *fakeSpace) offerMedia(chat, id, kind string) {
	s.offer(wireOwed{Kind: "media", ChatID: chat, ID: id, MediaKind: kind})
}

func (s *fakeSpace) outcomeOf(kind, chat, id string) (wireOutcome, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, o := range s.outcomes {
		if o.Kind == kind && o.ChatID == chat && o.ID == id {
			return o, true
		}
	}
	return wireOutcome{}, false
}

func (s *fakeSpace) mediaCallCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mediaCalls
}

// ---- what the library's own messages give ----

func TestTheRecordedFilesAreToldByTheirDeclaredTypeAndKeepTheirHandle(t *testing.T) {
	cases := loadRecorded(t)
	want := map[string]struct{ kind, mime string }{
		"picture":        {fileKindPhoto, "image/png"},
		"voice-note":     {fileKindVoice, "audio/wav"},
		"rcs-one-to-one": {fileKindPhoto, "image/gif"},
	}
	for name, w := range want {
		m := fileMessage(t, caseNamed(t, cases, name))
		if m.File.Kind != w.kind || m.File.Mime != w.mime || m.File.Size <= 0 {
			t.Errorf("%s: the file is %+v, want %s %s with a size", name, m.File, w.kind, w.mime)
		}
		if m.File.Ref.MediaID == "" || len(m.File.Ref.Key) == 0 {
			t.Errorf("%s: the file has no handle to download it by", name)
		}
		// a message that is only a file keeps its label, which the space hides under the file
		if m.Text != mimeLabel(w.mime) {
			t.Errorf("%s: the text is %q, want its label %q", name, m.Text, mimeLabel(w.mime))
		}
	}
}

// withWordsAndAFile is a recorded message that carries a file, with the words a person typed added to it (its own file part is the library's).
func withWordsAndAFile(t *testing.T, c recordedCase, words string, extraFiles ...string) *gmproto.Message {
	t.Helper()
	var src *gmproto.Message
	for _, m := range c.Msgs {
		for _, p := range m.GetMessageInfo() {
			if p.GetMediaContent() != nil {
				src = m
			}
		}
	}
	if src == nil {
		t.Fatalf("no recorded message with a file in %s", c.Name)
	}
	m := proto.Clone(src).(*gmproto.Message)
	var parts []*gmproto.MessageInfo
	for _, p := range m.GetMessageInfo() {
		if p.GetMediaContent() != nil {
			parts = append(parts, p)
		}
	}
	if words != "" {
		parts = append(parts, &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: words}}})
	}
	for _, mime := range extraFiles {
		mc := proto.Clone(parts[0].GetMediaContent()).(*gmproto.MediaContent)
		mc.MimeType, mc.MediaID = mime, "extra-"+mime
		parts = append(parts, &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: mc}})
	}
	m.MessageInfo = parts
	return m
}

func TestWordsWithAFileLoseTheFilesLabelAndASecondFileKeepsItsOwn(t *testing.T) {
	cases := loadRecorded(t)
	pic := caseNamed(t, cases, "picture")
	hi, _ := textFromMessage(withWordsAndAFile(t, pic, "look at this"))
	if hi.Text != "look at this" || hi.File == nil || hi.File.Kind != fileKindPhoto {
		t.Errorf("words and a photo: %q %+v", hi.Text, hi.File)
	}
	two, _ := textFromMessage(withWordsAndAFile(t, pic, "", "audio/ogg"))
	if two.Text != "[Photo] [Voice note]" || two.File == nil || two.File.Kind != fileKindPhoto {
		t.Errorf("a photo and a voice note: %q %+v", two.Text, two.File)
	}
	// the first file that is worth copying is the one the space is told of, though a plain file comes first
	pdf, _ := textFromMessage(withWordsAndAFile(t, pic, "see", "application/pdf"))
	if pdf.Text != "see\n[File]" || pdf.File == nil || pdf.File.Kind != fileKindPhoto {
		t.Errorf("a photo and a document: %q %+v", pdf.Text, pdf.File)
	}
	// a file the phone has not given a handle for yet (an MMS picture it has not uploaded) is told as the kind its type says, not as a plain file: the space keeps the kind it is first told
	for mime, kind := range map[string]string{"image/png": fileKindPhoto, "image/jpeg": fileKindPhoto, "image/heic": fileKindImage, "image/heif": fileKindImage} {
		src := withWordsAndAFile(t, pic, "")
		for _, p := range src.GetMessageInfo() {
			if mc := p.GetMediaContent(); mc != nil {
				mc.MimeType, mc.DecryptionKey, mc.MediaID = mime, nil, ""
			}
		}
		bare, _ := textFromMessage(src)
		if bare.File == nil || bare.File.Kind != kind || bare.File.Mime != mime || bare.File.Ref.usable() {
			t.Errorf("%s with no handle yet: %+v, want kind %s and no usable handle", mime, bare.File, kind)
		}
	}
}

func TestEachDeclaredTypeIsToldAsTheKindItIs(t *testing.T) {
	for mime, kind := range map[string]string{
		"image/jpeg": fileKindPhoto, "image/png": fileKindPhoto, "image/webp": fileKindPhoto, "image/gif": fileKindPhoto,
		"image/heic": fileKindImage, "image/heif": fileKindImage,
		"audio/ogg": fileKindVoice, "audio/mp4": fileKindVoice, "audio/amr": fileKindVoice,
		"video/mp4": fileKindVideo, "video/3gpp": fileKindVideo,
		"image/bmp": fileKindFile, "application/pdf": fileKindFile, "text/x-vcard": fileKindFile, "": fileKindFile,
	} {
		if got := fileKindOf(mime); got != kind {
			t.Errorf("%q is %s, want %s", mime, got, kind)
		}
	}
}

func TestWhatGoesOnTheWireOfAFileIsHintsOnlyNeverItsHandle(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	file := fileMessage(t, pic).File
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return h.space.storedCount() > 0 })
	var m *wireMessage
	for _, s := range h.space.storedIn(pic.Chat.ID) {
		if s.File != nil {
			c := s
			m = &c
		}
	}
	if m == nil || m.File.Kind != fileKindPhoto || m.File.Mime != "image/png" || m.File.Size != file.Size {
		t.Fatalf("the file's hints are wrong: %+v", m)
	}
	all := h.space.allBytes()
	if bytes.Contains(all, []byte(file.Ref.MediaID)) || bytes.Contains(all, file.Ref.Key) {
		t.Error("a file's media id or its key reached the space")
	}
}

// ---- files in ----

func TestAFileTheSpaceAsksForIsDownloadedOnceWithinItsLimitAndBroughtToTheSpace(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.putFile(m.File.Ref.MediaID, pngBytes)
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	eventually(t, "the file kept", func() bool { _, ok := h.space.keptFile(pic.Chat.ID, m.ID); return ok })
	time.Sleep(60 * time.Millisecond) // more heartbeats: the space no longer offers it, and a repeat offer would not be copied twice while one is being copied
	got, _ := h.space.keptFile(pic.Chat.ID, m.ID)
	if !bytes.Equal(got, pngBytes) {
		t.Errorf("the space was brought %d bytes, want the phone's %d", len(got), len(pngBytes))
	}
	if n := len(h.phone.downloads()); n != 1 || h.space.mediaCallCount() != 1 {
		t.Errorf("the phone was asked %d times and the space brought %d times: once each", n, h.space.mediaCallCount())
	}
	if _, told := h.space.outcomeOf("media", pic.Chat.ID, m.ID); told {
		t.Error("a file that was copied is settled by its upload, not by an outcome")
	}
}

func TestTheHandleOfAFileSeenInTheFillIsRememberedSoThePhoneIsNotReadAgainForIt(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.putFile(m.File.Ref.MediaID, pngBytes)
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(pic.Chat.ID)) > 0 })
	before := len(h.phone.readChats())
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	eventually(t, "the file kept", func() bool { _, ok := h.space.keptFile(pic.Chat.ID, m.ID); return ok })
	if after := len(h.phone.readChats()); after != before {
		t.Errorf("the phone's chats were read %d times more to find a handle the bridge already had", after-before)
	}
}

func TestAfterARestartTheHandleIsFoundByReadingTheChatBackAndEveryFileThereIsRemembered(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.putFile(m.File.Ref.MediaID, pngBytes)
	// the space already holds the whole chat, so the fill pushes nothing and nothing is learned from it
	h.space.setNewest(pic.Chat.ID, pic.newest(), "x")
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	eventually(t, "the file kept", func() bool { _, ok := h.space.keptFile(pic.Chat.ID, m.ID); return ok })
	reads := 0
	for _, c := range h.phone.readChats() {
		if c == pic.Chat.ID {
			reads++
		}
	}
	if reads != 1 {
		t.Errorf("the chat was read %d times to find the handle", reads)
	}
}

func TestAFileOverItsLimitIsNeverDownloadedAndIsReportedTooLarge(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	// the recorded picture is 589,832 bytes: a photo within 10 MB. Told it is a video, the limit is 50 MB; told the file is bigger than its limit, none is downloaded.
	h.phone.mu.Lock()
	for i := range h.phone.msgs[pic.Chat.ID] {
		if h.phone.msgs[pic.Chat.ID][i].ID == m.ID {
			f := *h.phone.msgs[pic.Chat.ID][i].File
			f.Size = smallFileMax + 1
			h.phone.msgs[pic.Chat.ID][i].File = &f
		}
	}
	h.phone.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(pic.Chat.ID)) > 0 })
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	eventually(t, "the outcome", func() bool { _, ok := h.space.outcomeOf("media", pic.Chat.ID, m.ID); return ok })
	o, _ := h.space.outcomeOf("media", pic.Chat.ID, m.ID)
	if o.OK || o.Reason != "too-large" {
		t.Errorf("the outcome is wrong: %+v", o)
	}
	if n := len(h.phone.downloads()); n != 0 {
		t.Errorf("a file over its limit was downloaded (%d)", n)
	}
}

func TestAFileThatIsLongerThanItSaidIsReportedTooLargeAndNothingIsBrought(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.mu.Lock()
	h.phone.downloadErr = map[string]error{m.File.Ref.MediaID: errFileTooLarge}
	h.phone.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	eventually(t, "the outcome", func() bool { _, ok := h.space.outcomeOf("media", pic.Chat.ID, m.ID); return ok })
	o, _ := h.space.outcomeOf("media", pic.Chat.ID, m.ID)
	if o.Reason != "too-large" || h.space.mediaCallCount() != 0 {
		t.Errorf("outcome %+v, %d uploads", o, h.space.mediaCallCount())
	}
}

func TestAFileThePhoneNoLongerHasIsReportedGoneAndOneThatCannotBeGotIsReportedFailedAfterAFewTries(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	voice := caseNamed(t, h.cases, "voice-note")
	pm, vm := fileMessage(t, pic), fileMessage(t, voice)
	h.phone.mu.Lock()
	h.phone.downloadErr = map[string]error{vm.File.Ref.MediaID: errors.New("downloading the file failed (HTTP 503)")}
	h.phone.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, "no-such-message", "photo") // the message is not on the phone
	h.space.offerMedia(pic.Chat.ID, pm.ID, "photo")             // the phone has the message, and not the file (not put)
	h.space.offerMedia(voice.Chat.ID, vm.ID, "voice")           // a download that fails each time
	for _, want := range []struct{ chat, id, reason string }{
		{pic.Chat.ID, "no-such-message", "gone"},
		{pic.Chat.ID, pm.ID, "gone"},
		{voice.Chat.ID, vm.ID, "failed"},
	} {
		w := want
		eventually(t, "the outcome of "+w.id, func() bool { _, ok := h.space.outcomeOf("media", w.chat, w.id); return ok })
		if o, _ := h.space.outcomeOf("media", w.chat, w.id); o.Reason != w.reason {
			t.Errorf("%s: the reason is %q, want %q", w.id, o.Reason, w.reason)
		}
	}
	if n := countOf(h.phone.downloads(), vm.File.Ref.MediaID); n != mediaTriesMax {
		t.Errorf("the failing file was tried %d times, want %d", n, mediaTriesMax)
	}
}

func countOf(list []string, s string) int {
	n := 0
	for _, x := range list {
		if x == s {
			n++
		}
	}
	return n
}

func TestAPhoneThatDoesNotAnswerLeavesTheFileOwedAndNothingIsReported(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.putFile(m.File.Ref.MediaID, pngBytes)
	h.space.setNewest(pic.Chat.ID, pic.newest(), "x") // the handle must be found by reading the chat, which the phone does not answer at first
	h.phone.mu.Lock()
	h.phone.silentReads[pic.Chat.ID] = 3
	h.phone.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	eventually(t, "the file kept after the phone answers", func() bool { _, ok := h.space.keptFile(pic.Chat.ID, m.ID); return ok })
	if _, told := h.space.outcomeOf("media", pic.Chat.ID, m.ID); told {
		t.Error("a phone that did not answer was reported as a file that is gone or failed")
	}
}

func TestAFileTheSpaceDoesNotWantAnyMoreIsLeftAloneAndAnEmptyOneIsReportedFailed(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	voice := caseNamed(t, h.cases, "voice-note")
	pm, vm := fileMessage(t, pic), fileMessage(t, voice)
	h.phone.putFile(pm.File.Ref.MediaID, pngBytes)
	h.phone.putFile(vm.File.Ref.MediaID, nil)
	h.space.mu.Lock()
	h.space.mediaErrs = []error{&SpaceError{Call: "media", Status: 409}}
	h.space.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, pm.ID, "photo")
	eventually(t, "the 409 answered", func() bool { return h.space.mediaCallCount() >= 1 })
	if _, told := h.space.outcomeOf("media", pic.Chat.ID, pm.ID); told {
		t.Error("a file the space did not want was reported")
	}
	h.space.offerMedia(voice.Chat.ID, vm.ID, "voice")
	eventually(t, "the outcome", func() bool { _, ok := h.space.outcomeOf("media", voice.Chat.ID, vm.ID); return ok })
	if o, _ := h.space.outcomeOf("media", voice.Chat.ID, vm.ID); o.Reason != "failed" {
		t.Errorf("an empty file: %+v", o)
	}
}

func TestAChatHeLeftOutHasNoFileDownloadedAndABridgeThatDoesNotCopyFilesIgnoresTheOffer(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.putFile(m.File.Ref.MediaID, pngBytes)
	h.space.setLeftOut(pic.Chat.ID)
	h.start()
	defer h.stop()
	h.live()
	h.space.offerMedia(pic.Chat.ID, m.ID, "photo")
	time.Sleep(80 * time.Millisecond)
	if len(h.phone.downloads()) != 0 || h.space.mediaCallCount() != 0 {
		t.Error("a file of a chat the owner left out was copied")
	}

	g := newHarness(t)
	g.cfg.Media, g.cfg.Pictures = false, false
	g.phone.putFile(m.File.Ref.MediaID, pngBytes)
	g.start()
	defer g.stop()
	g.live()
	g.space.offer(wireOwed{Kind: "media", ChatID: pic.Chat.ID, ID: m.ID, MediaKind: "photo"})
	time.Sleep(80 * time.Millisecond)
	if len(g.phone.downloads()) != 0 {
		t.Error("a bridge that does not say it copies files copied one")
	}
	g.space.mu.Lock()
	defer g.space.mu.Unlock()
	for _, w := range g.space.works {
		if w.Media || w.Pictures {
			t.Error("a bridge with files off said it copies files")
		}
	}
}

func TestOnlyTheKindsTheSpaceCopiesAreAskedForAndAMediaItemItCannotReadIsIgnored(t *testing.T) {
	h := newHarness(t)
	pic := caseNamed(t, h.cases, "picture")
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(
		wireOwed{Kind: "media", ChatID: pic.Chat.ID, ID: "x", MediaKind: "file"},
		wireOwed{Kind: "media", ChatID: pic.Chat.ID, MediaKind: "photo"},
		wireOwed{Kind: "media", ID: "y", MediaKind: "photo"},
		wireOwed{Kind: "somethingelse"},
	)
	time.Sleep(80 * time.Millisecond)
	if len(h.phone.downloads()) != 0 {
		t.Error("an item the bridge cannot read was acted on")
	}
	h.space.mu.Lock()
	defer h.space.mu.Unlock()
	if len(h.space.outcomes) != 0 {
		t.Errorf("an item the bridge cannot read was reported: %+v", h.space.outcomes)
	}
}

// ---- the chats read again for their files ----

func TestAChatTheSpaceAsksToBeReadAgainIsPushedAsHistoryWithOnlyItsFilesAndMarkedAfterwards(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	h.space.setNewest(pic.Chat.ID, pic.newest(), "x") // the space holds the chat: the fill reads nothing, so what is pushed is what the re-read pushed
	h.space.mu.Lock()
	h.space.mediaRead = []string{pic.Chat.ID}
	h.space.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the marker", func() bool {
		for _, p := range h.space.pushed() {
			if len(p.MediaRead) > 0 {
				return true
			}
		}
		return false
	})
	var carried, marker int
	var markerAt, lastFileAt = -1, -1
	for i, p := range h.space.pushed() {
		if len(p.MediaRead) > 0 {
			marker++
			markerAt = i
			if len(p.Messages) != 0 || p.MediaRead[0] != pic.Chat.ID {
				t.Errorf("the marker push is wrong: %+v", p)
			}
			continue
		}
		for _, m := range p.Messages {
			if m.ChatID == pic.Chat.ID {
				carried++
				lastFileAt = i
				if m.File == nil || !p.Mirror {
					t.Errorf("a message of the re-read without its file, or not history: %+v", m)
				}
			}
		}
	}
	if marker != 1 || carried == 0 || markerAt < lastFileAt {
		t.Errorf("%d markers, %d messages, the marker at %d after the messages at %d", marker, carried, markerAt, lastFileAt)
	}
	time.Sleep(60 * time.Millisecond)
	if len(h.space.pushed()) > 0 {
		n := 0
		for _, p := range h.space.pushed() {
			n += len(p.MediaRead)
		}
		if n != 1 {
			t.Errorf("the chat was marked %d times: it is read once", n)
		}
	}
}

func TestAChatWithNoFilesInItsLastThirtyDaysIsMarkedAllTheSame(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	plain := caseNamed(t, h.cases, "sms-one-to-one")
	h.space.setNewest(plain.Chat.ID, plain.newest(), "x")
	h.space.mu.Lock()
	h.space.mediaRead = []string{plain.Chat.ID, "c-not-on-the-phone"}
	h.space.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "both marked", func() bool {
		n := 0
		for _, p := range h.space.pushed() {
			n += len(p.MediaRead)
		}
		return n == 2
	})
}

func TestAReadAgainThatFailsIsTriedAgainAfterAPauseAndAChatHeLeftOutIsNotRead(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	left := caseNamed(t, h.cases, "voice-note")
	h.space.setNewest(pic.Chat.ID, pic.newest(), "x")
	h.space.setNewest(left.Chat.ID, left.newest(), "x")
	h.space.setLeftOut(left.Chat.ID)
	h.phone.mu.Lock()
	h.phone.failReads[pic.Chat.ID] = 2
	h.phone.mu.Unlock()
	h.space.mu.Lock()
	h.space.mediaRead = []string{pic.Chat.ID, left.Chat.ID}
	h.space.mu.Unlock()
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the chat marked after the failed reads", func() bool {
		for _, p := range h.space.pushed() {
			for _, id := range p.MediaRead {
				if id == pic.Chat.ID {
					return true
				}
			}
		}
		return false
	})
	for _, c := range h.phone.readChats() {
		if c == left.Chat.ID {
			t.Error("a chat the owner left out was read for its files")
		}
	}
}

// ---- one picture out ----

func (s *fakeSpace) setPicture(b []byte, typ string) {
	s.mu.Lock()
	s.picture, s.pictureType = b, typ
	s.mu.Unlock()
}

func offerPicture(h *harness, chat, words string, bytes []byte, typ string) {
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-9", Key: keyA, Text: words, ChatID: chat, Picture: &wirePicture{Type: typ, Size: len(bytes)}})
}

func TestAPictureIsFetchedCheckedAndSentWithTheWordsUnderItOnceUnderTheKey(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.setPicture(pngBytes, "image/png")
	h.start()
	defer h.stop()
	h.live()
	offerPicture(h, person.Chat.ID, "  The red box.  ", pngBytes, "image/png")
	eventually(t, "the outcome", h.reported(1))
	time.Sleep(60 * time.Millisecond)
	jobs := h.phone.sends()
	if len(jobs) != 1 {
		t.Fatalf("the phone was asked to send %d times", len(jobs))
	}
	j := jobs[0]
	if j.Key != keyA || j.Text != "The red box." || j.Picture == nil || !bytes.Equal(j.Picture.Bytes, pngBytes) || j.Picture.Mime != "image/png" || j.Picture.Name != "Photo.png" || j.ChatPhoneID != person.Chat.PhoneID {
		t.Errorf("the send asked of the phone is wrong: %+v", j)
	}
	if o := h.space.sendsReported()[0]; !o.OK || o.MessageID != "d-9" || o.Key != keyA {
		t.Errorf("the outcome is wrong: %+v", o)
	}
	h.space.mu.Lock()
	calls := len(h.space.pictureCalls)
	h.space.mu.Unlock()
	if calls != 1 {
		t.Errorf("the picture was fetched %d times", calls)
	}
}

func TestAPictureAloneGoesWithNoWordsAndAJpegIsToldAsOne(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.setPicture(jpgBytes, "image/jpeg")
	h.start()
	defer h.stop()
	h.live()
	offerPicture(h, person.Chat.ID, "", jpgBytes, "image/jpeg")
	eventually(t, "the outcome", h.reported(1))
	j := h.phone.sends()[0]
	if j.Text != "" || j.Picture == nil || j.Picture.Mime != "image/jpeg" || j.Picture.Name != "Photo.jpg" {
		t.Errorf("the send asked of the phone is wrong: %+v", j)
	}
}

func TestAPictureThatCannotBeFetchedOrIsNotTheOneOfferedIsRefusedBeforeAnythingIsSent(t *testing.T) {
	for name, tc := range map[string]struct {
		setup  func(*fakeSpace)
		offer  func(*harness, string)
		reason string
	}{
		"the space will not give it": {
			setup:  func(s *fakeSpace) { s.pictureErr = &SpaceError{Call: "picture", Status: 409} },
			offer:  func(h *harness, chat string) { offerPicture(h, chat, "x", pngBytes, "image/png") },
			reason: "PICTURE_NOT_FETCHED",
		},
		"a page of words is not a picture": {
			setup: func(s *fakeSpace) { s.picture, s.pictureType = []byte("<script>alert(1)</script>"), "image/png" },
			offer: func(h *harness, chat string) {
				offerPicture(h, chat, "x", []byte("<script>alert(1)</script>"), "image/png")
			},
			reason: "BAD_PICTURE",
		},
		"another length than offered": {
			setup:  func(s *fakeSpace) { s.picture, s.pictureType = pngBytes, "image/png" },
			offer:  func(h *harness, chat string) { offerPicture(h, chat, "x", append(pngBytes, 1, 2, 3), "image/png") },
			reason: "BAD_PICTURE",
		},
		"another kind than offered": {
			setup:  func(s *fakeSpace) { s.picture, s.pictureType = pngBytes, "image/png" },
			offer:  func(h *harness, chat string) { offerPicture(h, chat, "x", pngBytes, "image/jpeg") },
			reason: "BAD_PICTURE",
		},
		"a type that is not one that goes out": {
			setup:  func(s *fakeSpace) { s.picture, s.pictureType = pngBytes, "image/gif" },
			offer:  func(h *harness, chat string) { offerPicture(h, chat, "x", pngBytes, "image/gif") },
			reason: "BAD_PICTURE",
		},
		"words over a caption": {
			setup: func(s *fakeSpace) { s.picture, s.pictureType = pngBytes, "image/png" },
			offer: func(h *harness, chat string) {
				offerPicture(h, chat, strings.Repeat("w", maxCaption+1), pngBytes, "image/png")
			},
			reason: "TOO_LONG",
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			person := caseNamed(t, h.cases, "rcs-one-to-one")
			tc.setup(h.space)
			h.start()
			defer h.stop()
			h.live()
			tc.offer(h, person.Chat.ID)
			eventually(t, "the outcome", h.reported(1))
			time.Sleep(40 * time.Millisecond)
			if n := len(h.phone.sends()); n != 0 {
				t.Errorf("the phone was asked to send %d times: nothing may be", n)
			}
			if o := h.space.sendsReported()[0]; o.OK || o.Reason != tc.reason {
				t.Errorf("the outcome is %+v, want the refusal %s", o, tc.reason)
			}
		})
	}
}

func TestAPictureGoogleWouldNotTakeIsReportedAsNothingSentAndNotSentAgain(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.space.setPicture(pngBytes, "image/png")
	h.phone.sendFn = func(SendJob) (SendResult, error) {
		return SendResult{}, &SendRefusedError{Reason: "PICTURE_NOT_UPLOADED"}
	}
	h.start()
	defer h.stop()
	h.live()
	offerPicture(h, person.Chat.ID, "x", pngBytes, "image/png")
	eventually(t, "the outcome", h.reported(1))
	time.Sleep(60 * time.Millisecond)
	if o := h.space.sendsReported()[0]; o.OK || o.Reason != "PICTURE_NOT_UPLOADED" {
		t.Errorf("the outcome is wrong: %+v", o)
	}
	if n := len(h.phone.sends()); n != 1 {
		t.Errorf("the phone was asked %d times", n)
	}
}

func TestAWordlessSendIsStillRefusedAndABridgeThatDoesNotSendPicturesRefusesOne(t *testing.T) {
	h := newHarness(t)
	person := caseNamed(t, h.cases, "rcs-one-to-one")
	h.cfg.Pictures = false
	h.space.setPicture(pngBytes, "image/png")
	h.start()
	defer h.stop()
	h.live()
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-1", Key: keyA, Text: "   ", ChatID: person.Chat.ID})
	h.space.offer(wireOwed{Kind: "send", MessageID: "d-2", Key: keyB, Text: "x", ChatID: person.Chat.ID, Picture: &wirePicture{Type: "image/png", Size: len(pngBytes)}})
	eventually(t, "both outcomes", h.reported(2))
	reasons := map[string]string{}
	for _, o := range h.space.sendsReported() {
		reasons[o.MessageID] = o.Reason
	}
	if reasons["d-1"] != "EMPTY" || reasons["d-2"] != "BAD_PICTURE" {
		t.Errorf("the reasons are %v", reasons)
	}
	if len(h.phone.sends()) != 0 {
		t.Error("something was sent")
	}
}

func TestOnlyAPngOrAJpegIsToldFromItsFirstBytes(t *testing.T) {
	if sniffPicture(pngBytes) != "image/png" || sniffPicture(jpgBytes) != "image/jpeg" {
		t.Error("a png and a jpeg are told by their first bytes")
	}
	for _, b := range [][]byte{nil, {0x89, 0x50}, []byte("GIF89a"), {0xff, 0xd8}, []byte("<svg onload=alert(1)>")} {
		if sniffPicture(b) != "" {
			t.Errorf("%q is not a picture that goes out", b)
		}
	}
}

// setFile puts a file on the phone's message, as the phone's copy of the message changes when it uploads a picture.
func setFile(h *harness, chat, id string, f *FileInfo) {
	h.phone.mu.Lock()
	defer h.phone.mu.Unlock()
	for i := range h.phone.msgs[chat] {
		if h.phone.msgs[chat][i].ID == id {
			h.phone.msgs[chat][i].File = f
		}
	}
}

// a picture's message can come before its handle (an MMS picture the phone has not uploaded): the space is told what the picture is, whatever the handle
func TestAPictureWithNoHandleYetIsToldAsAPictureAndReportedFailedIfThePhoneNeverGivesOne(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	setFile(h, pic.Chat.ID, m.ID, &FileInfo{Kind: fileKindImage, Size: 75784, Mime: "image/heic"})
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(pic.Chat.ID)) > 0 })
	var told *wireFile
	for _, s := range h.space.storedIn(pic.Chat.ID) {
		if s.ID == m.ID {
			told = s.File
		}
	}
	if told == nil || told.Kind != fileKindImage || told.Mime != "image/heic" || told.Size != 75784 {
		t.Fatalf("a picture with no handle yet was told as %+v", told)
	}
	// the phone still has no handle: nothing is downloaded, and after its few tries the space is told it failed (not that the file is gone)
	h.space.offerMedia(pic.Chat.ID, m.ID, "image")
	eventually(t, "the outcome", func() bool { _, ok := h.space.outcomeOf("media", pic.Chat.ID, m.ID); return ok })
	if o, _ := h.space.outcomeOf("media", pic.Chat.ID, m.ID); o.OK || o.Reason != "failed" {
		t.Errorf("a picture with no handle after its tries: %+v", o)
	}
	if n := len(h.phone.downloads()); n != 0 {
		t.Errorf("a file with no handle was downloaded (%d)", n)
	}
}

func TestAPictureThatHadNoHandleWhenItsMessageCameIsCopiedOnceThePhoneHasOne(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	pic := caseNamed(t, h.cases, "picture")
	m := fileMessage(t, pic)
	h.phone.putFile("heic-media", pngBytes)
	setFile(h, pic.Chat.ID, m.ID, &FileInfo{Kind: fileKindImage, Size: 75784, Mime: "image/heic"})
	h.start()
	defer h.stop()
	h.live()
	eventually(t, "the fill", func() bool { return len(h.space.storedIn(pic.Chat.ID)) > 0 })
	// the phone has uploaded the picture since: its message now carries the handle, and the bridge, remembering none, finds it by reading the chat back
	setFile(h, pic.Chat.ID, m.ID, &FileInfo{Kind: fileKindImage, Size: 75784, Mime: "image/heic", Ref: FileRef{MediaID: "heic-media", Key: []byte("k"), Size: 75784}})
	h.space.offerMedia(pic.Chat.ID, m.ID, "image")
	eventually(t, "the file kept", func() bool { _, ok := h.space.keptFile(pic.Chat.ID, m.ID); return ok })
	got, _ := h.space.keptFile(pic.Chat.ID, m.ID)
	if !bytes.Equal(got, pngBytes) {
		t.Errorf("the space was brought %d bytes, want the phone's %d", len(got), len(pngBytes))
	}
}
