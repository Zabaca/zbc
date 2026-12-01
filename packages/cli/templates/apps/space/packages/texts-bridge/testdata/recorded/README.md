# Recorded fixtures

Objects the Messages library (libgm) made on a real phone, as protobuf bytes: decode a `.pb` with the library's own type (`proto.Unmarshal`), the type name is in `manifest.json`. They are for the bridge's tests, so its mapping is proven on what the library really hands over and not on structures written by hand.

Made by `go run . probe --record testdata/recorded` from the main checkout, with the phone. Never edit them by hand; record again.

**Nothing real is in them.** Every word of text, every name, every phone number, sender, id, media key and address was replaced by an invented one, the same real value always by the same invented value in every file; shapes are kept (a phone number stays a phone number, a short code a short code, an alphanumeric sender alphanumeric, lengths roughly). Kinds, statuses, flags, sizes and mime types are as the phone gave them. Times are shifted back by a whole number of weeks (28), so weekday and hour are kept; tests use their own clock. Fields the library's types do not know were dropped. `fixtures_test.go` fails if a value is not one the generator in `anon.go` makes.

- `manifest.json`: every file, its protobuf type, and what is told of it (transport, kind of other side, group, unread; per message: from me, kind, readable, status, attachment types).
- `cases/<name>/conversation.pb`: a `conversations.Conversation` as the conversation list returned it.
- `cases/<name>/message-NN.pb`: a few `conversations.Message` of that chat, newest first, as the message list returned them.
- `live/event-NN-<kind>.pb`: what the phone pushed on the live stream after connecting, a `conversations.Conversation` or `conversations.Message` (`isOld` in the manifest says the library marked it as replayed history).

## Cases

- `rcs-one-to-one`: a one-to-one RCS chat with a person (RCS, person, read).
- `sms-one-to-one`: a one-to-one SMS chat with a person (SMS, person, read).
- `rcs-group`: an RCS group (RCS, group, read).
- `mms-group`: an SMS/MMS group (SMS, group, read).
- `short-code`: a business sender that is a short code (SMS, short code, read).
- `picture`: a chat with a picture (RCS, person, read).
- `voice-note`: a chat with a voice note or other audio (RCS, person, read).
- `unread`: a person chat the phone marks unread (RCS, person, unread).
- `read-with-reply`: a person chat the phone marks read (one where the owner answered is preferred) (RCS, person, read).

Not recorded, nothing of the kind on the phone (the last 30 days, then one older page of its most recent conversations of that kind): named-sender, business-chat.

A case the last 30 days held none of was taken from one older page of the newest conversations of that kind; the probe's counts never use those.
