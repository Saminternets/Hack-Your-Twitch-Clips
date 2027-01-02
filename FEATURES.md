# Feature list

The goal is to get from a finished stream to good YouTube Shorts and Reels with as little work as possible. "Sim" numbers refer to the 33 findings from simulated streams.

## Step 1: Stream Deck buttons

- [x] Four labeled buttons, with a custom label for any of them
- [x] Save OBS's own recording time and the video's file name, not only the clock (sim 1). Still to check on real OBS
- [x] Write each press to disk at once, and survive a crash or restart (sim 5)
- [x] Show an error when OBS is closed or not recording (sim 2)
- [x] Flip the key and show the saved time after a press (sim 12)
- [x] Save the first video's name when OBS splits a recording or crashes (sim 17, 18)
- [x] Show "Paused" when the recording is paused, and save nothing (sim 19)
- [x] Keep one marker file when the plugin restarts after a pause (sim 20)
- [x] Save the time of the press when OBS is slow, and show "No reply" if it never answers (sim 21)
- [x] Matching chapter markers in OBS
- [x] Undo the last mark (sim 10)
- [x] A "that was a while ago" button that looks back two and a half minutes (sim 3)
- [ ] Press again to end a long moment (sim 4)
- [x] Notice a frozen or crashed OBS and connect to the one that answers, also in the middle of a press
- [x] Check OBS and redraw the keys when the Stream Deck is plugged back in
- [x] Carry on after the Stream Deck app restarts, and open a recording that ended meanwhile
- [x] Dim the buttons while OBS is not recording, so they never look ready when they are not (sim 2)
- [ ] Show the number of marks on the buttons (sim 12)
- [ ] Warn if OBS records standard MP4, which a crash can ruin (sim 5)

## Step 2: Look through the recording and save clips

- [x] Open by itself on the first marked moment when the recording ends
- [x] Show each mark with the footage around it: 30 seconds before and 10 after, or 90 before for Story (sim 4)
- [x] Join marks that overlap, and keep every label (sim 8)
- [x] Adjust the length by dragging the ends, with 5-second buttons, or from the keyboard (sim 3)
- [x] Look anywhere else in the recording, and save a clip there too
- [x] Save only when asked, as a separate file in a chosen folder, while the next moment opens
- [x] Cut exactly at the chosen times and keep every audio track separate (sim 7, 11)
- [x] Skip and relabel (sim 10)
- [x] Work with recordings that were split, moved or cut off by a crash, up to their last second (sim 17, 18, 24)
- [x] Never save or skip a clip before it is showing (sim 22)
- [x] Keep the keyboard shortcuts working after choosing a label (sim 23)
- [x] End clips where the recording ends (sim 26)
- [x] Count every click on the 5-second buttons, also while footage loads (sim 27)
- [x] Keep a failed save on screen, with the clip's name
- [x] Play the next moment by itself after a save or skip, without waiting for saves to finish
- [x] Name saved clips nobody marked by why they were suggested
- [x] Suggest moments nobody marked, from laughing, shouting, loudness and Twitch chat (sim 9)
- [x] Choose how many moments are suggested, or none
- [x] Suggest a tighter start and end, cut in pauses, for any clip (sim 13)
- [x] Open any video file, also one without marks
- [ ] Check the suggestions on real streams and tune them. So far they are only measured on generated ones
- [ ] Learn from which suggestions were saved and skipped
- [ ] Open HEVC recordings faster. The page now says when it is converting, but the first moment can take about 20 seconds (sim 25)
- [ ] Change one label of a joined clip without replacing the others
- [ ] Show the first moment while the length of a crashed recording is worked out, which takes about 40 seconds for 3 GB
- [ ] Change how much time each label adds from the settings

## Step 3: Vertical editor and export

- [x] Make it a Short in one step: a clip opens with the facecam layout, captions and balanced sound already applied, ready to export
- [x] Saved layouts, with facecam above gameplay as the default, set once (sim 6)
- [x] A short hook title over the first few seconds
- [x] Read mic, game and music as separate tracks from the OBS recording, and say once which is which (sim 7)
- [x] Set the mic and game volume per clip and hear the mix before exporting
- [x] Lower the game automatically while the mic is talking, with a control for how much
- [x] Tell talking apart from a mic's steady hiss (sim 28)
- [x] Keep long words inside the picture (sim 29)
- [x] Keep the shortcuts working after moving a slider, and leave the title with Escape (sim 30)
- [x] Show all of the facecam box, whatever its shape (sim 31)
- [x] Set the size of the facecam, zoom the facecam and the game, and drag either one to show another part
- [x] Even out loudness so every clip plays at a similar volume
- [x] Mute the music track on export unless you turn it up (sim 16)
- [x] Drag the title into place, snapping to the area Shorts and Reels leave clear (sim 14)
- [x] Automatic captions made on this computer, which you can correct (sim 15)
- [x] Keep corrected lines when captions are made again (sim 32)
- [x] Light up each word of a caption as it is said
- [x] Begin a Short with a second or two of its best moment, so the hook comes first (sim 13)
- [x] Say so when a clip became longer than its captions (sim 33)
- [x] Warn when a clip passes 60 seconds (sim 16)
- [x] Export one clip at 1080 x 1920
- [x] Export all saved clips at once
- [x] Offer a clip again when it changed after its Short was exported
- [x] Open the folder with the Shorts and YouTube's upload page when they are done
- [x] Type a Short's title while reviewing, and name its file after it

## Later

- [x] Combine saved clips into one longer horizontal video, with chapters for YouTube
- [ ] Support a hotkey or foot pedal (sim 9)
- [ ] Save a poll or quiz question with each clip, to add in the YouTube app
- [ ] Upload to YouTube as a private draft
