# Hack Your Twitch Clips

Mark good moments from a Stream Deck while you record in OBS, then turn them into YouTube Shorts and Instagram Reels.

**Status:** the Stream Deck buttons work in automated tests against stand-ins for Stream Deck and OBS. They have not been tried on a real Windows machine yet. The review page and the vertical editor are not built. See [FEATURES.md](FEATURES.md) for the plan.

## Set up the buttons on Windows

You need Windows 10 or later, Stream Deck 7.1 or later, and OBS.

1. There is no download yet, so build the installer with the steps under [Work on it](#work-on-it). Then open `dist\com.saminternets.stream-clipper.streamDeckPlugin` and let Stream Deck install it.
2. In OBS, open **Tools > WebSocket Server Settings**, turn the server on, and copy the password.
3. In Stream Deck, drag **Funny**, **Big play**, **Story** and **Mark** from the **Stream Clipper** group (the plugin's name in Stream Deck) onto your keys.
4. Click any one of those keys and paste the OBS password. All the buttons share it.
5. Start recording in OBS and press a button. The key flips for a second and shows the recording time it saved.

A button shows **No OBS** if it can't connect, **Not recording** or **Paused** if OBS isn't recording right now, and **No reply** if OBS takes over 5 seconds to answer. Nothing is saved in those cases. You can give any button its own label in its settings.

OBS also gets a chapter marker with the same label. OBS writes those into Hybrid MP4 and Hybrid MOV recordings only.

## Where the timestamps go

Each recording gets one file in `stream-clipper\markers` in your Windows user folder. Each line is added the moment it happens, so a crash doesn't lose earlier marks.

```jsonl
{"type":"start","at":"2026-01-01T20:00:00.000Z","recordDirectory":"D:/Recordings","path":"D:/Recordings/stream.mp4"}
{"type":"mark","at":"2026-01-01T20:12:34.000Z","label":"Funny","ms":754000}
{"type":"stop","at":"2026-01-01T21:00:00.000Z","path":"D:/Recordings/stream.mp4"}
```

`ms` is the recording time in milliseconds. If OBS splits a recording, a `file` line gives each new video's path and the time it began. If OBS crashes, there is no `stop` line.

## Work on it

Use Node.js 24 or later.

```sh
npm install
npm test       # type check, build, and end-to-end tests
npm run pack   # makes the installer in dist/
```

## License

[MIT](LICENSE)
