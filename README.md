# Hack Your Twitch Clips

Mark good moments from a Stream Deck while you record in OBS, then turn them into YouTube Shorts and Instagram Reels.

**Status:** the Stream Deck buttons, the page for saving clips and the page for making Shorts work in automated tests with stand-ins for Stream Deck and OBS. The plugin installs and runs on Windows, but has not been tried through a whole recording there yet. See [FEATURES.md](FEATURES.md) for the plan.

## Set it up on Windows

You need Windows 10 or later, Stream Deck 7.1 or later, and OBS.

1. Open Terminal and run `winget install Gyan.FFmpeg`. The clipper uses ffmpeg to read and cut video. Restart Stream Deck afterwards so it can find it.
1. There is no download yet, so build the installer with the steps under [Work on it](#work-on-it). Then open `dist\com.saminternets.stream-clipper.streamDeckPlugin` and let Stream Deck install it.
2. In OBS, open **Tools > WebSocket Server Settings**, turn the server on, and copy the password.
3. In Stream Deck, drag **Funny**, **Big play**, **Story**, **Mark**, **Look back**, **Undo** and **Review clips** from the **Stream Clipper** group (the plugin's name in Stream Deck) onto your keys.
4. Click any one of those keys and paste the OBS password. All the buttons share it.
5. Start recording in OBS. The buttons turn from dim to bright. Press one. The key flips for a second and shows the recording time it saved.

The buttons are dim while OBS is closed, paused or not recording. Press one then and it shows **No OBS** if it can't connect, **Not recording** or **Paused** if OBS isn't recording right now, and **No reply** if OBS doesn't answer, even on a new connection. Nothing is saved in those cases. You can give any button its own label in its settings.

**Look back** is for when you notice late: it marks the last two and a half minutes, and **Tighten** on the clip page finds the best part in them. **Undo** takes back the last mark, and pressing it again takes back the one before.

You can unplug the Stream Deck and plug it back in, or restart OBS or the Stream Deck app, in the middle of a recording. The marked moments stay, and the keys show what OBS is doing as soon as they are back. If OBS freezes or crashes, the plugin notices within about 10 seconds and connects to the OBS that answers.

OBS also gets a chapter marker with the same label. OBS writes those into Hybrid MP4 and Hybrid MOV recordings only.

## Save clips after the stream

When you end the recording, your browser opens on the first moment you marked, with the footage around it already selected. The **Review clips** button opens the same page at any time.

1. Press **Space** to watch the clip.
2. Drag its ends, or use the 5-second buttons, to change the length.
3. Press **S** to save it or **X** to skip it. The next moment opens and plays while the clip saves.

Press **T** to cut a clip close to its best part, at pauses in the sound. Press it again to go back.

Click the line at the top to look anywhere else in the recording. Only the parts you save become files. They go to `Videos\Stream clips` unless you choose another folder in **Settings**, where you can also stop the page from opening by itself.

Saved clips are the full picture with every OBS audio track kept separate.

Under the clip you can type a **Title on the Short** (**N**). The exported Short shows it and its file is named after it, which is also the title YouTube suggests when you upload it.

Once some clips are saved, two buttons above the list work on all of them:

- **Export Shorts** makes a vertical video of each saved clip, with the layout, sound and captions you used last. Make the first Short yourself, so the clipper knows where your facecam is. If you change a clip later, it is offered again.
- **Join clips** puts them in one longer video, in the order they happened, and gives you the chapters to paste on YouTube.

When either is done, **Open the folder** shows the files and **Upload to YouTube** opens YouTube's upload page, so you can drag them in.

## Moments it finds by itself

When a recording ends, the clipper listens to it and suggests moments you didn't mark. They come below your own, best first, with the reason: **Laughing**, **Shouting**, **Got loud** or **Chat reacted**. You can review your own marks while it listens. A 3-hour recording takes a few minutes, at low priority.

- **Settings > Moments to find by itself** sets how many you get, or turns it off.
- For **Chat reacted**, fill in your Twitch channel in the settings before you record. The clipper reads the public chat without signing in. It keeps when a message came and how much of a reaction it was, not its words or who wrote it.
- If you told the Short editor which track is your mic, it listens to the mic too, which works better than one track with everything.
- **Add a video** under your recordings opens any video file, such as an older recording or a downloaded stream.

It goes by sound and chat, not by what happens in the game, so a great play in silence is only found if chat reacts. It can also take a shouting game character for you. In tests with real laughing and shouting mixed into game sound, about four in five of its best suggestions were right, and about one in three moments was missed even in a long list.

Laughing and shouting are recognized by [YAMNet](https://github.com/tensorflow/models/tree/master/research/audioset/yamnet), a small neural network by Google that comes with the clipper and runs on your computer. For laughing and shouting it was trained further on labelled clips from [Kinetics-700](https://github.com/cvdfoundation/kinetics-dataset), mixed with game sound.

## Make a Short

Press **E** on any clip to turn it into a vertical video for YouTube Shorts and Instagram Reels.

1. The first time, drag a box around your whole facecam. It goes above the game in every Short.
   - **Facecam size** sets how much of the height it gets. The game takes the rest.
   - **Zoom the facecam** and **Zoom the game** go from the whole picture to a close-up. Any space left over is filled with a blurred copy.
   - Drag either picture in the preview to choose which part of it shows.
2. If OBS records your mic, game or music on their own tracks, say which track is which. Each gets its own volume, and the game goes down while you talk. Music is off unless you turn it up, because it can get a video blocked.
3. Type a title for the first few seconds and drag it into place. It stays inside the area the apps leave clear.
4. Press **Make captions** to have your words written on the video, a few at a time. Correct them in the list, and empty a line to leave it out. Lines you corrected stay when you make captions again. After the first time, captions appear by themselves when you open a clip, unless you turn that off. Each word lights up as it is said, which you can turn off too.
5. Under **Beginning**, choose whether the Short first shows a second or two of its best moment and then plays from the start. It picks the loudest part, and you can choose another place.
6. Press **E** again to export. The video goes in a **Shorts** folder inside your clips folder.

Your layout, sizes, title style, caption style, beginning and sound carry over to the next Short.

Captions are made on your computer by [Whisper](https://github.com/ggml-org/whisper.cpp), which is part of the ffmpeg you installed. It needs version 8.1 or later. The first time, the clipper downloads a 190 MB speech model for English from [Hugging Face](https://huggingface.co/ggerganov/whisper.cpp). For another language, set `SPEECH_MODEL_URL` to the address of another model from that page. Your sound is never uploaded.

To record separate tracks, open **Settings > Output > Recording** in OBS and tick the audio tracks you want, then choose which sound goes on which track in **Edit > Advanced Audio Properties**. Keep everything on track 1, because the clip page plays that one.

The page runs on your own computer, and your recordings are never uploaded.

## Where the timestamps go

Each recording gets one file in `stream-clipper\markers` in your Windows user folder. Each line is added the moment it happens, so a crash doesn't lose earlier marks.

```jsonl
{"type":"start","at":"2026-01-01T20:00:00.000Z","recordDirectory":"D:/Recordings","path":"D:/Recordings/stream.mp4"}
{"type":"mark","at":"2026-01-01T20:12:34.000Z","label":"Funny","ms":754000}
{"type":"stop","at":"2026-01-01T21:00:00.000Z","path":"D:/Recordings/stream.mp4"}
```

`ms` is the recording time in milliseconds. If OBS splits a recording, a `file` line gives each new video's path and the time it began. If OBS crashes, there is no `stop` line. An `undo` line takes back the newest mark before it that is left.

Other files with the same name sit beside it: `.review.json` has what you decided on the review page, `.chat` when chat reacted, `.found.json` the moments the clipper found, and `.heard-0.json` how the recording sounds. You can delete the last two to have a recording listened to again.

## Work on it

Use Node.js 24 or later. The tests need ffmpeg. The pages are tested in Chrome with [Puppeteer](https://pptr.dev), which downloads its own copy of Chrome during `npm install`.

```sh
npm install
npm test           # type check, build, and all tests
npm run test:page  # only the pages, in Chrome
npm run test:find  # only finding moments
npm run review     # runs the review page without Stream Deck
npm run pack       # makes the installer in dist/
```

## License

[MIT](LICENSE). The fonts in `app/web/design/fonts` have their own [SIL Open Font License](app/web/design/fonts). The sound recognition in `app/hearing` is under the [Apache License 2.0](app/hearing/LICENSE).
