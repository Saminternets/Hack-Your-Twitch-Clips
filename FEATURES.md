# Feature list

The goal is to get from a finished stream to good YouTube Shorts and Reels with as little work as possible. "Sim" numbers refer to the 21 findings from a simulated stream.

## Step 1: Stream Deck buttons

- [x] Four labeled buttons, with a custom label for any of them
- [x] Save OBS's own recording time and the video's file name, not only the clock (sim 1). Still to check on real OBS
- [x] Write each press to disk at once, and survive a crash or restart (sim 5)
- [x] Show an error when OBS is closed or not recording (sim 2)
- [x] Flip the key and show the saved time after a press (sim 12)
- [x] Save the first video's name when OBS splits a recording or crashes (sim 17, 18)
- [x] Show "Paused" when the recording is paused, and save nothing (sim 19)
- [x] Keep one marker file when the plugin restarts after a pause (sim 20)
- [x] Save the time of the press when OBS is slow, and show "No reply" after 5 seconds (sim 21)
- [x] Matching chapter markers in OBS
- [ ] Undo the last mark (sim 10)
- [ ] A "that was a while ago" button that looks back 2 minutes (sim 3)
- [ ] Press again to end a long moment (sim 4)
- [ ] Show recording status and the number of marks on the buttons (sim 2, 12)
- [ ] Warn if OBS records standard MP4, which a crash can ruin (sim 5)

## Step 2: Review page

- [ ] Show each mark as a rough clip, with a window set per label: 30 seconds before and 10 after by default, longer for Story (sim 4)
- [ ] Extend a clip to any point in the recording (sim 3)
- [ ] Merge marks whose clips overlap, and keep every label (sim 8)
- [ ] Keep, skip or relabel from the keyboard (sim 10)
- [ ] Suggest a tighter start and end, so the hook comes first (sim 13)

## Step 3: Vertical editor and export

- [ ] Saved layouts, with facecam above gameplay, set once (sim 6)
- [ ] Read mic, game and music as separate tracks from the OBS recording, with a name for each (sim 7)
- [ ] Set the mic and game volume per clip and hear the mix before exporting
- [ ] Lower the game automatically while the mic is talking, with a control for how much
- [ ] Even out loudness so every clip plays at a similar volume
- [ ] Mute the music track on export (sim 16)
- [ ] Drag text into place, snapping to the area Shorts and Reels leave clear (sim 14)
- [ ] Automatic captions made on this computer, which you can correct (sim 15)
- [ ] Warn when a clip passes 60 seconds (sim 16)
- [ ] Export exact cuts at 1080 x 1920, one clip or all kept clips at once (sim 11)

## Later

- [ ] Suggest unmarked moments from loud audio or chat spikes, and support a hotkey or foot pedal (sim 9)
- [ ] Save a poll or quiz question with each clip, to add in the YouTube app
- [ ] Upload to YouTube as a private draft
