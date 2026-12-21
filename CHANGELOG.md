# WiseTV for Windows: changes

The section for each version becomes the text of its GitHub release, which the app shows when it offers the update.

## 1.7.1
- If your provider suddenly sends an empty channel list, WiseTV keeps your channels, favorites and hidden groups
- Series recordings: a rule records the channel you made it on, not another one that shares its guide
- Scheduled recordings follow the guide when a program moves, and use your new Start early and End late minutes, or a new password, right away
- Rewinding live TV can't fill your PC's disk anymore. After several hours on one channel, the picture may reload for a moment and rewind starts over

## 1.7.0
- Catch-up lists go right up to the show that's on now. Many providers update their list only every few hours; WiseTV now fills in the rest
- Catch-up and live TV are joined: in a show that's still on, jumping ahead as far as live TV switches to the channel. A mark on the bar shows where live is, and how far behind you are
- New Live TV button while watching catch-up (or press End): goes straight to the channel as it is now

## 1.6.1
- Catch-up: jumping ahead no longer gets stuck on "Loading". If your provider refuses or goes quiet, WiseTV asks again by itself, and tells you if it really can't get that part (press Play to try again)
- Catch-up: if the connection breaks in the middle of a program, it carries on from there instead of closing as if the program had finished
- Catch-up: in a program that's still on, jumping ahead stops at the newest part your provider has saved

## 1.6.0
- New: back up and restore (Settings, under Playlists). Saves your playlists, favorites, hidden groups, series rules and settings in a file, and puts them back from one. A backup also works in WiseTV on a Fire TV or phone, and the other way around. Add a backup password to save your logins too, locked with it
- New: put your favorite channels in your own order (Settings > Order of favorites, or "Move in favorites" in a favorite's menu)
- New: pause a series rule without deleting it (Recordings > Series rules). Its upcoming recordings come off the schedule until you resume it
- Favorites you add, remove or move while a playlist is updating are no longer lost

## 1.5.6
- Recordings of HLS channels (most of the free channels, for example) no longer repeat or skip a few seconds when the connection drops. A channel whose stream ends is no longer recorded over and over
- Channel groups: leaving the screen with Esc or the mouse's back button now loads the guide for groups you just turned on, the same as Done
- Usernames and passwords with characters like / ? # % or spaces now work for playing channels, movies and series
- If a newer update comes out while an older one is waiting to be installed, you get the newer one

## 1.5.5
- Catch-up while something is recording: WiseTV now tells you the recording is using your connection, and what you're watching keeps playing. Before, the picture stopped and it said the provider didn't have the program
- After the first catch-up program you play, WiseTV asks your provider for each one once instead of twice, and tries again if the provider refuses for a moment

## 1.5.4
- The "behind live" label no longer pops up in the corner. How far behind live you are shows on the timeshift bar with the controls, and when paused. It is now set when you pause or rewind and stays put, instead of flickering

## 1.5.3
- Catch-up: fast-forward and rewind now work. Your provider can't jump inside a past program, so WiseTV asks it for the program from the minute you jump to (jumps land on whole minutes)
- Catch-up starts with the same stream settings your provider's live channels need, so it no longer freezes at the start

## 1.5.2
- Catch-up lists no longer show a program twice when your provider lists it twice

## 1.5.1
- A program's menu lists "Watch from the start" and "Catch-up" after the recording choices, the same order as on the Fire TV and phone apps

## 1.5.0
- New: pause and rewind live TV (timeshift). WiseTV keeps the last 30 minutes of the channel you're watching on this PC's disk: pause as long as you like, rewind with ← (Shift+← for 30 seconds), skip ahead with →, and press End or the Live button to jump back to live. A timeline shows how far behind live you are. Change the length or turn it off in Settings > Playback
- New: catch-up. On channels where your provider keeps past programs (marked ↺ in the guide), open a program's menu for "Watch from the start", or "Catch-up" to pick from the past days' programs. Also in the player's Options
- The control row under the picture fits smaller windows (icons only, with tooltips)

## 1.4.0
- New: Settings > Recording > "Name recordings for Plex". Recordings are saved as Show\Season 01\Show - S01E05 - Title (or Show - 2026-12-10 when the guide has no episode number), so a Plex TV library picks them up. While recording, the file has a temporary name Plex ignores, and it gets its real name when the recording finishes
- Recording to a network folder (like \\PLEX-PC\Recordings): if that folder can't be reached when a recording starts, or stops answering during one, the recording is saved in Videos\WiseTV instead of being lost
- WiseTV no longer freezes for a moment when the recordings folder is on a computer that's switched off

## 1.3.0
- Search shows channels, the TV guide, movies and series straight away; Plex results follow (a slow or offline Plex server no longer holds everything up, and gives up after 12 seconds)
- Adding or editing an Xtream playlist is more forgiving: if the address doesn't work as typed, WiseTV also tries it with http/https swapped and with just the server name. Clearer messages when the server can't be reached
- Next episode: if a recording is using your connection, you now get the usual message instead of nothing happening. Plex next episodes now come with their subtitles
- TV guide: episode numbers show as "S1 E5" instead of the guide's internal codes
- Playlists with no TV guide link no longer reload every time WiseTV starts
- American spellings throughout ("program", "canceled")

## 1.2.0
- Movies and episodes: new buttons to go back or forward 30 seconds and 10 seconds. Clicking a button several times quickly adds the jumps together
- The play/pause button is now in the middle of the controls, bigger and between the skip buttons
- Keyboard: Shift + ← / → jumps 30 seconds (← / → still jump 10)

## 1.1.13
- Fixed: in full screen, moving the mouse or clicking could bring up the Windows taskbar over the picture, and it stayed until you left and re-entered full screen

## 1.1.12
- Fixed: in full screen, a thin strip of the picture showed down the right-hand edge beside the top and bottom bars (Windows kept WiseTV's controls layer a few pixels narrower than the screen)

## 1.1.11
- Fixed: with a lot of Movies or Series categories, the category list on the left squashed its rows so the names overlapped and couldn't be read. The same fix applies to the channel list in the player and other long lists

## 1.1.10
- Fixed: on Windows, clicks and mouse movement over the picture never reached WiseTV at all (your log showed none arriving). An invisible layer over the picture now catches them, so clicking the picture shows the controls again (click again to hide them), moving the mouse brings them up, and the guide preview's buttons appear when you point at it

## 1.1.9
- Fixed: after 1.1.8 the live TV controls wouldn't come back. Clicking the picture shows them again (click again to hide them), and moving the mouse across the picture brings them up too
- WiseTV now notes mouse clicks over the video in its log file, to help track down any remaining mouse problems

## 1.1.8
- Fixed (second try): the live TV controls now go away 8 seconds after you click the picture. Moving the mouse no longer brings them up; it only shows the pointer
- Click the picture again to hide the controls straight away
- Using a button on the control row, or moving the mouse over it, keeps the controls up for another 8 seconds

## 1.1.7
- New free playlist: Free-TV (worldwide), about 2,200 free-to-air channels grouped by country (Settings → Playlists → + Free channels)
- Playlists that list both a combined TV guide and its per-country parts now download only the combined one, so the guide loads much faster

## 1.1.6
- Fixed: the controls you get by clicking the picture (and the guide preview's buttons) didn't go away on their own. Windows reports a "mouse moved" every time the controls appear or disappear, even when the mouse is still, and WiseTV took that as you moving it. Now only real mouse movement keeps them up

## 1.1.5
- Fixed: with a big playlist (hundreds of channel groups) the TV Guide's playlist and group list squashed its rows so the names couldn't be read
- A "Find a group" box appears at the top of that list when there are lots of groups; just start typing, press Enter to pick the first match
- The list is a little wider, and pointing at a long group name shows it in full

## 1.1.4
- Click the picture while watching live TV to get a row of controls: pause/play, channel up and down, last channel, volume, record, channel list, back to the TV Guide, options (audio, subtitles, picture size) and full screen on/off
- The controls stay up while the channel is paused or while the pointer is over them

## 1.1.3
- Point at the TV guide's preview to get a full-screen button, a mute button and a volume slider
- Fixed: the mouse didn't work over the video (moving it now brings back the player controls; clicking, double-clicking, right-clicking and the scroll wheel work too)
- The pointer hides by itself after a few seconds of full-screen video

## 1.1.2
- Fixed: black picture with working sound on Windows (newer Chromium hid the video player's window)
- Settings: "Open WiseTV's data folder" to find the log files

## 1.1.1
- Fixed: video could be black on Windows while the sound played
- Volume slider and mute button at the top of the video screen (the mouse wheel and + / − keys still work too)

## 1.1.0
- WiseTV now checks for updates when it starts (and every few hours) and can update itself
- Free channels: 13 free playlists (Samsung TV Plus, XUMO, Roku Channel, Local Now and more) on the Add playlist screen
- Switch between playlists from the TV guide's group menu

## 1.0.1
- Free channel playlists

## 1.0.0
- First Windows version: TV guide with live preview, full-screen player, recordings with series rules, movies and series, Plex, search
