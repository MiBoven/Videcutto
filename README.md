# Videcutto

*Videos go cut & play!*

A privacy-friendly video editor and compressor that runs entirely in your browser. Cut, split, reorder and join videos on a timeline, then export them as a much smaller MP4 — no uploads, no server, works offline.

**Live at:** [videcutto.michels.world](https://videcutto.michels.world)

## Features

### Loading
- Select, drag & drop or **paste** (Ctrl+V, as in JPG75 is Enough) one or several **videos** (MP4, MOV, M4V — what phones and cameras record), **images** (JPG, PNG, WebP, GIF, AVIF; HEIC where the browser supports it) and **audio files** (MP3, M4A, WAV, FLAC, OGG)
- **Gallery / Files** toggle above the picker on phones and tablets (hidden on desktop, where it makes no difference):
  - **Gallery** uses the OS media picker — quick, but Android doesn't preserve the original file name
  - **Files** opens the regular file browser and keeps real file names
- **Start with an empty canvas:** a new project with a 16:9 Full HD canvas and a 4-second anthracite color clip
- **Fragmented MP4** (streaming downloads, Safari/OBS "fragmented" recordings) is supported as well; a short note appears when a video has no sound
- Videos are read **on demand** straight from the file instead of being loaded into memory as a whole, so even multi-gigabyte recordings open instantly
- New media are appended to the end of the main track; *Add → As overlay* puts them on a track above, at the playhead. You can also drop or paste files into the editor

### Images and color clips
- **Images** become clips of 4 seconds (adjustable); very large photos are scaled to max. 4096 px on the long side, EXIF orientation is respected
- **Color clips** (*Add → Color clip*) are single-color images: 4 seconds, anthracite and 1920×1080 by default; color, duration and size (presets, *Like canvas* or custom) are adjustable
- Both behave like videos on the timeline: cut, copy, paste, delete, reorder, overlay

### Pre-trimming
- For large videos, a **trim dialog** appears before the editor: drag the start/end handles (or use *Start here* / *End here* while previewing) to keep only the part you need
- "Large" means > 150 MB or > 3 min on phones/tablets, and > 1 GB or > 15 min on desktop
- Pre-trimming is instant — nothing is re-encoded; it simply limits which part of the file goes onto the timeline
- Configurable in **Settings**: offer for large videos (default), for every video, or never

### Text & fonts
- **Add → Text** creates a text clip (4 s) at the playhead on an upper track; it behaves like an image clip (trim, move, copy, transitions, Position/Rotate/Animate tabs, multi-selection)
- **Text tab:** content (multi-line, emojis), font, size (in % of the canvas height, so it looks the same at any resolution), bold, italic, alignment, line and letter spacing, color, opacity, outline (color, width), shadow (color, softness, distance), background box (color, opacity, padding, corners); styles *Title*, *Subtitle* (bottom centre with box) and *Lower third* (bottom left). Several selected text clips get style changes together
- Size in the Position tab, pinch and mouse wheel scale the text relative to its font size; text has no crop and no Fit/Fill
- **Built-in fonts** (in `fonts/`, Latin subset, WOFF): Inter, Poppins, Montserrat, Oswald, Bebas Neue, Lora, Playfair Display, Pacifico, Dancing Script, JetBrains Mono (SIL Open Font License) and Permanent Marker (Apache License 2.0); licenses in `fonts/licenses/`. They are loaded on first use; the service worker keeps them in a separate cache that survives app updates
- **Own fonts:** *Add a font file…* (TTF, OTF, WOFF, WOFF2; also by drag & drop into the editor) or *Use an installed font…* (Local Font Access API, Chrome/Edge desktop). The font is copied into the project (working copy), listed in the Contents list (＋ adds a text in it), saved in project files and restored on other devices
- Text is drawn into its own canvas at output resolution and composited like an image — identical in preview and export; fonts are loaded before exporting

### Transitions & animations
- Where two clips of a visual track meet, a small **+** sits on the cut; tap it to add a transition, tap the **⧓** marker to edit it in the transition panel
- Types: **Cross-fade, Dip to black, Dip to white, Wipe** (left/right/up/down), **Slide** (left/right/up/down), **Zoom** (in/out), **Circle** and **Blur** (falls back to a cross-fade where the browser can't blur canvases)
- Duration 0.1–3 s (default 0.5 s, at most half the shorter clip). The two clips **overlap** by the duration, so the project gets that much shorter; on the magnetic main track the following clips move up, on free tracks the second clip moves into the first (moving one of them later removes the transition)
- **Move the cut** (roll edit): the slider in the transition panel or dragging the **⧓** marker sideways moves the transition — the first clip ends later and the second starts later in its media (or the other way round), the overall length stays the same. Limited by the media of videos and sounds and by the clip lengths; dragging snaps to the playhead; one undo step
- The sound is cross-faded (equal power) during the transition; switch it off for a hard cut in the middle
- **Apply to all cuts on this track**; a new transition starts with the type and duration chosen last; transitions are saved with the project, undoable and included in the export (preview and export use the same drawing code). On the main track each clip keeps its own background (color or blur) during the transition
- **Animate tab** (videos, images, color clips, texts; replaces the Fade tab): separate **In** and **Out** animations, each with a duration (0–10 s) and any combination of **Fade** (from/to the background, on upper tracks to transparent), **Zoom in**, **Zoom out**, **Slide** (← → ↑ ↓ = direction of the motion; the clip travels one canvas width/height), **Spin** (one turn), **Blur** and **Pop** (springy scale). Switching an effect on while the duration is 0 gives it 0.5 s (1.5 s for text pieces). Several selected clips get the same animation. While the Position/Rotate tab is open, the selected clip is shown without its animation
- **Text pieces:** text clips can appear/disappear as a whole, **line by line, word by word, letter by letter** (staggered; every piece gets the chosen effects, its background box fades) or like a **typewriter** (letters appear one after the other; out: removed backwards)
- Videos: *Sound fades along* (on by default) keeps the sound fades the same as the animation durations
- Existing picture fades of older projects are kept (they are an In/Out animation with Fade only); preview and export use the same animation code

### Audio
- **Audio files** — MP3, M4A/AAC, WAV, FLAC, OGG/Opus (whatever the browser can decode; Safari has no OGG) — via *Add → Audio*, drag & drop or paste. They land at the playhead on the topmost **audio track** with room, or on a new one
- **Audio tracks** lie below the main track; they hold sound only (pictures can't be dragged onto them and vice versa). Clips sit freely in time, gaps are silent. Track header: 🔊 mute; tap it for volume, order and delete
- **Snapping:** while dragging, clips on free tracks (audio and overlays) snap to the start and end of all other clips to the playhead and to index points — within 14 px on desktop, 20 px on touch screens. A **blue line across all tracks** shows where the clip docks; Android phones vibrate briefly on each new snap (can be switched off in Settings). The magnet button below the timeline turns snapping off (remembered); hold Alt to move freely for a moment
- **Detach audio** (clip panel of a video): the sound becomes an audio clip right below, the video is muted. Both are independent afterwards (gluing comes later); undo reverts it
- **Audio tab** for videos and audio clips: **volume** 0–200 % (amplified above 100 %, a soft limiter prevents clipping) and **fade in / fade out** in seconds (smooth curve). Fades show as dark ramps, a changed volume as a badge on the clip
- **Waveform** on audio clips — computed once (also for detached video sound, in the background) and saved with the project
- Track volume × clip volume; all audible clips are mixed
- Preview: `<audio>` elements play the sound; volumes above 100 % use Web Audio (switched on with the first play that needs it)
- Exporting decodes audio files completely (48 kHz stereo) — fine for songs; a note appears for files longer than 30 min on phones / 2 h on desktop. Storage like videos: working copy on phones, linked original on desktop
- A project can consist of sound only — the video then shows the canvas background (audio-only export follows in a later version)

### Tracks (multiple timelines)
- The **main track** is at the bottom, under all others. It is **magnetic**: clips follow each other without gaps and are reordered by dragging. In its track settings the magnet can be switched off ("released") to place clips freely in time — gaps show the canvas background; switching it back on closes the gaps in the current order
- **Overlay tracks** above it are free: clips sit at any time, empty space is transparent, so the tracks below show through. Higher tracks are drawn on top
- **Add → As overlay** (videos & images, or a color clip) places the new clip at the playhead on the lowest overlay track with room — a new track is created if none has space. Overlays start at **50 % size, centred** (Size *Free*), ready to be moved
- **Move clips between tracks:** select a clip, then drag it up or down (and sideways). On the magnetic main track a marker shows where it will be inserted; on free tracks it snaps to the playhead and the edges of other clips. If there is no room at the drop position — or you drop above the top track — a new track is created. Only the selected clip can be dragged (also with the mouse), so scrolling never moves clips by accident
- **Track header** (left of each track): 👁 **hide** and 🔊 **mute** the track. Tap the header for the **track settings**: **opacity** 0–100 %, **volume** 0–100 %, move the track **up/down**, **delete** the track (overlay tracks), and *Magnetic* for the main track
- Empty overlay tracks disappear automatically
- The timeline grows with the tracks up to a limit, then scrolls vertically; how many tracks are visible before it scrolls is set in **Settings** (default 3 on phones, 5 on desktop). On phones the main track is taller, overlay tracks are flatter
- All audible clips are mixed; hidden tracks keep their sound, muted tracks stay silent
- **Background blur** uses the picture of the main track only
- A hint appears when three or more videos play at the same time — the preview may stutter on slower devices, the export is not affected

### Editing
- Timeline with thumbnail strips. **Phones/tablets:** the playhead stays fixed in the centre — scroll the timeline to scrub. **Desktop:** the playhead moves freely — click or drag in the time ruler, or drag the red line; scrolling only moves the view, and during playback the view pages along
- **Fit** button between the zoom buttons: the whole project, or — with a clip selected — that clip at about 80 % of the width (phones also move the playhead into it)
- **Exact timing** (clips on free tracks): the *Start* field in the clip panel accepts `0:43.79`, `43.79` or `1:02:03.5` (comma works too); if another clip is in the way, the clip moves to a new track. Nudge buttons move by ±1 s / ±0.1 s / ±0.01 s and stop at neighbouring clips; on desktop `Alt` + `←`/`→` (0.1 s) and `Alt` + `Shift` + `←`/`→` (0.01 s). A series of nudges is one undo step. Clips on the magnetic main track follow their order instead (release the magnet to place them freely)
- **+** above the track headers adds an empty video track (on top) or audio track (at the bottom) as a drop target; tracks added by hand stay until deleted, automatically created tracks disappear when empty
- Preview player with play/pause, frame-by-frame stepping and a time display
- Toolbar: **Undo / Redo** fixed on the left, **Add** (videos & images or a color clip, on the main track or as overlay) fixed on the right; in between **Cut** at the playhead (split icon — splits the selected clip, otherwise the clip of the main track under the playhead), **Copy**, **Paste** at the playhead and **Delete**. Pasting a clip copied from the magnetic main track inserts it there (splitting a clip if necessary); clips from overlay tracks are pasted as overlays. If space ever runs out, only the middle part scrolls
- **Clip panel:** appears below the timeline while a clip is selected — **Mute** (videos), and for images/color clips the **duration**; for color clips also **color** and **size**
- **Reorder / move** clips by dragging the selected clip (tap or click to select first)
- **Trim** with the handles at the start and end of the selected clip: on the magnetic main track the following clips move along (ripple), on free tracks a clip stops at its neighbours; videos and sounds can't grow beyond their file (or pre-trimmed range), images and color clips can; edges snap to clip edges and the playhead (Alt = free); fades are shortened if needed; one undo step per drag
- **Multi-selection:** desktop — `Ctrl`/`⌘` + click adds or removes a clip, `Shift` + click selects the clips between two clips (on one track by order, across tracks by time), dragging a frame in an empty part of the timeline selects the clips in it, `Ctrl` + `A` selects all, `Esc` clears. Phones — long-press a clip or tap **Select** in the toolbar, then tap clips; a bar shows the count with *All* and *Done*. Works on all selected clips: Delete, Copy/Paste (distances kept; clips that shared a track share one again; main-track clips are inserted as a block), Cut (all selected clips under the playhead), Mute, volume & fades, Detach audio, nudging (±1 s / ±0.1 s / ±0.01 s, Alt + arrows) and dragging together (in time on free tracks with snapping; clips of the magnetic main track move as a block to a new place and the others shift along), and crop/position/rotate (applied to all selected pictures; crop not for color clips)
- **Mark an area:** **Mark** in the toolbar, then drag in the time ruler (drag an edge to change it; snaps to clip edges, index points and the playhead). The area covers all tracks; tap a track inside it to limit it to that track. Right-click / long-press the area: *Export this area…* (export scope *Marked area*: the parts of all clips inside it), *Make it a clip of its own* (cuts at both edges, selects the pieces), *Copy* (paste like copied clips), *Cut out* (the magnetic main track closes the gap, other tracks keep it), *Copy to a new track* (same times, one new track per source track). `Ctrl` + `C`, `Delete` and `Esc` work on the area while marking
- **Contents** (fold-out card in the settings column; folded when a project is created or opened, unless it was left unfolded in that project — remembered per project; formerly *Media*): grouped into **Files, Texts, Color clips and Transitions**. Tap a text or color clip to select it and move the playhead to where it is fully visible; tap a transition to open it in the transition panel at its middle. Texts are shown in their font and color. The summary line counts everything (e.g. *2 files · 3 texts · 1 transition*). **Files:** every file of the project with preview/waveform, length or size and how often it's used — also files no clip uses anymore (they now stay until removed). Tap a file to select all its clips and **fold out its uses**: one line per clip with start–end, track, where it starts in the file, length and what is applied (track hidden / visibility %, cropped, rotated/flipped, moved/sized, in/out animations, transitions in/out, muted / volume / sound fades, no sound) — tap a line to select that clip and jump there. While the list is open, everything **under the playhead** gets a thin accent mark on its left (files, uses, texts, color clips, transitions, index points; it follows the playhead during playback), and what is **selected** gets the full accent frame — as in the timeline. **Index points** group: tap to jump, ✎ to edit. The **trash can** deletes a single clip (in a file's uses), a text, a color clip, a transition or an index point right there; if the clip is linked (transitions, attached clips) a question says what happens first. Text thumbnails use a neutral background (light grey for dark text); ＋ adds it again at the playhead (⧉ as overlay); 🗑 removes an unused file (undo steps that still need it are dropped); missing files can be relinked right there; on desktop drag a file onto a track. Unused missing files no longer block opening a project
- Mute all audio at once with the speaker button
- **Undo / Redo** — 10 steps by default (adjustable in Settings, 1–100); the steps are saved with the project, so they still work after a reload. Files that older steps refer to are kept until those steps are gone
- Zoom the timeline with the zoom buttons, pinch, or Ctrl + mouse wheel
- Keyboard shortcuts on desktop:

  | Key | Action |
  |---|---|
  | `Space` | Play / pause |
  | `←` / `→` | Previous / next frame |
  | `Shift` + `←` / `→` | Jump 1 second |
  | Click/drag in the ruler | Set the playhead (desktop) |
  | `C` or `S` | Cut at playhead |
  | `M` | Mute / unmute clip |
  | `I` | Add an index point at the playhead |
  | `Delete` / `Backspace` | Delete selected clip |
  | `Esc` | Deselect clip |
  | `Ctrl` + `C` / `V` | Copy clip(s) / paste clip(s) or files from the clipboard |
  | `Ctrl` + click, `Shift` + click | Add to the selection / select a range |
  | `Ctrl` + `A` | Select all clips |
  | `Ctrl` + `Z` / `Y` | Undo / redo |
  | `Home` / `End` | Jump to start / end |
  | `Alt` + `←` / `→` | Move the selected clip by 0.1 s (`Shift`: 0.01 s) |
  | `Ctrl` + `E` | Open the *Create video* window |
  | `?` | Help & shortcuts |

### Index points & attaching
- **Index points** (flag button below the timeline, or `I`; called *markers* in 0.12.0): an index point at the playhead — a colored diamond in the time ruler with a dashed line across the tracks. **Tap** one to jump there; tap it again (when the playhead is on it) to **name** it, pick one of five **colors**, *Jump here* or *Delete*; **drag** it in the ruler to move it (snaps to clip edges and the playhead). Dragged and trimmed clips (and the ⧓ of a transition's neighbours) **snap to index points**. They are saved with the project, take part in undo/redo and are listed in Contents. If one is already at the playhead, the button opens it instead of adding a second one
- **📎 Attach** (Clip tab of a clip on an upper or audio track): the clip sticks to the main-track clip below it (or the last one before it) and **moves along when that clip moves** — e.g. when you delete, cut, trim or reorder clips before it on the main track. The clip itself can still be moved freely (it stays attached). Works for several selected clips at once; 📎 on the clip in the timeline shows it. If the main-track clip is deleted, the attached clip stays where it is

### Projects
- **Any number of projects**, each saved automatically after every change (clips, canvas, export settings, name)
- The start screen lists **Your projects** (most recent first) with cover image, name, clip count, length, last change and the storage they use; total storage and free space are shown below the list (with a warning when space gets low)
- Per project: **open**, **rename**, **duplicate**, **files & storage (ⓘ)** and **delete**
- Choosing media or *Start with an empty canvas* on the start screen always creates a **new project** (named after the first file, or "Project N"); nothing is discarded anymore
- The project name is shown above the preview in the editor and can be edited there
- **Duplicate** asks how: **share the video files** (no extra space — a shared working copy is only deleted when no project needs it anymore) or **independent copies** (needs the same space again, shown beforehand)
- **Several tabs:** each project has its own address (`#p=…`), so a reload reopens the same project and different projects can be edited side by side in different tabs. Opening a project that is already open in another tab asks first; the other tab then stops editing and saving it (Web Locks API). The list marks projects that are open in this or another tab
- **Files & storage (ⓘ):** lists every video/image of a project and where it is kept — *working copy in this browser's storage* (with size), *linked to the original file* (desktop) or *not stored*. Browsers never reveal folder paths for privacy reasons, so moved or renamed files are found again with **Relink…**; on desktop you can also switch between **Copy to browser** and **Use original** (frees space)
- Deleting a project removes only the copies no other project uses; original files are never touched
- The single project of versions 0.2–0.5 is moved into the list automatically

### Project files (.videcutto) — other devices & backups
- **Save project file** (⇪ next to the project name, or *Export project file* on a project card) creates a `.videcutto` file (the extension is defined in one place, `PROJECT_EXT` in `js/app.js`; older extensions stay importable if the app is renamed):
  - **Project only** — cuts, canvas and settings, a few KB. On the other device the videos and images are selected again and recognised automatically (by file size)
  - **Project with all files** — everything included (trimmed working copies only contain the chosen part); the size is shown beforehand. Opens on the other device without selecting anything
- **Download** or **Share** the file (cloud, USB stick, messenger, e-mail …)
- **Import** with *Import a project file (.videcutto)…* on the start screen, or drop/paste the file anywhere. It becomes a new project (the name gets "(2)" if it already exists); included files are stored as working copies
- The file is a standard ZIP archive (uncompressed, ZIP64 for files over 4 GB) with `project.json` and a `media/` folder. It is built as a Blob of references to the original files, so even very large projects are never loaded into memory — each file is only read once to compute its checksum

### Saving & restoring media
- **Phones/tablets:** each video gets a **working copy** in the browser's private storage (OPFS) right after loading — after pre-trimming only the chosen part is copied, losslessly (no re-encoding). This keeps videos available after a reload and fixes Android revoking the picker's read permission after a while ("The requested file could not be read…"). Preparing a big video can be **cancelled** — it is then used straight from the picked file
- **Desktop Chrome/Edge:** the app remembers the original files (File System Access API) instead of copying them; after a reload one click on *Allow access* reopens them
- **Everywhere (fallback):** if a video is missing — no copy, storage cleared, or access lost while editing — a dialog lists it and you **select it again**. Files are matched automatically by size (and by length/resolution as a fallback), so renamed files are recognised; all cuts are kept. Clips of videos that can't be found can be removed instead
- Working copies of videos no longer used anywhere (timeline, undo/redo, clipboard) are deleted automatically
- **Settings → Project** shows how much space the open project and all projects use and lets you **delete** the open project
- Leftover working copies that no project refers to (e.g. after a crash) are cleaned up after a day
- Projects are saved with all tracks (format version 3); projects of earlier versions open as a single main track

### Crop, position, size & rotation (per clip)
The clip panel has four tabs — **Clip**, **Crop**, **Position**, **Rotate**. Opening a transform tab moves the playhead into the selected clip so it can be edited directly in the preview; on phones the preview then stays pinned at the top while you scroll the panel.
- **Edit in the preview from every tab** (except Audio): a selected picture (video, image, color clip, text) shows a dashed frame and can be dragged right away. A **tap next to it deselects** it
- **Phones/touch:** one finger moves — the move starts once the finger has rested ~150 ms, so taps and double taps never shift it; two fingers size it. **Double-tap** it to switch to **Turn** (label in the preview, straightening grid): one finger turns it around its centre, two fingers turn and size; double-tap again (or tap next to it) to go back to moving
- **Mouse (desktop):** drag = **move**; hold **Shift** = **turn** around the centre; **Ctrl** = **size**; **Shift+Ctrl** = **free size** (width and height apart — pictures and texts are stretched); **Shift+Ctrl+Alt** = **crop** (the crop frame appears while the keys are held; drag a handle, inside, or anywhere — then the nearest edge follows). The preview shows the current mode and cursor. Turning snaps to 45° steps (hold Alt for free); Shift + mouse wheel turns in 1° steps (with Alt 0.1°)
- **Crop** (videos and images): drag the frame or its corners in the preview (the whole picture is shown, the cut-off part darkened). Presets *Free*, *Like canvas*, 16:9, 9:16, 1:1, 4:5, 4:3 keep their ratio while resizing; *Reset crop*
- **Use as canvas** (in the Crop tab): the canvas takes the crop's aspect ratio and the export its exact pixel size, and the clip is fitted to fill it — together with *Selected clip* this saves just that section of a video
- **Position:** 3×3 anchor grid (as in JPG75's watermark position) — e.g. top left puts the clip's top-left corner into the canvas' top-left corner, bottom center its bottom edge centre onto the canvas' bottom centre; choosing an anchor removes any manual offset
- **Move** the clip by dragging it in the preview (finger or mouse) — also beyond the canvas edges; parts outside are cut off, the canvas size never changes. A dashed frame shows where the clip lies. Fine-tune with the arrow pad (0.5 % per tap), ⊙ returns to the anchor
- **Snap** while dragging (guide lines appear): the element's **centre and edges** snap to the canvas **edges and centre lines** — so its centre can also sit exactly on an edge or a corner; **off by default** (since 0.12.1), switch it on in the Position tab; hold Alt on desktop to move freely
- **Size:** *Fit* (whole clip visible, default), *Fill* (canvas covered), *Free* with a slider (10–400 %), pinch with two fingers or scroll the mouse wheel over the preview
- **Keep a point in place** (Position tab, videos): *Pick a point*, then tap it in the preview — Videcutto follows it through the clip (about half the clip's length on a desktop) and shifts the picture inside its frame so that the point always stays where it was in that frame. Size, crop, rotation and position still work as usual. While the point is out of the picture its place is estimated from its surroundings, and a note says when; *Set the point again here* corrects it from any frame (it is then followed from both sides). *Crop empty edges* cuts to the part that is filled in every frame; otherwise the canvas background shows there. One undo step, saved with the project; both halves of a split clip keep it
- **Rotate:** 90° left/right, flip horizontally/vertically, and a **straightening wheel** like in phone galleries: drag it (1 px = 0.1°, a tick per degree, a long tick every 10°, flicks keep turning a little), mouse wheel / arrow keys 0.1°, Page Up/Down 1°, double-click = 0; buttons −1°, −0.1°, 0°, +0.1°, +1°. A grid (two lines each way, over the whole canvas) appears while turning. By default the picture **keeps its size** while turning (straightening never changes it — the size only follows the 90° buttons) — whatever turns out of the canvas is simply cut off. **Keep inside the canvas** (Rotate tab) makes it smaller instead, so the whole turned picture stays visible (how clips turned before 0.13 keep looking). **Straighten inside the frame** (Crop tab, videos and images): the picture turns inside its own frame and zooms in just enough that no empty corners show — like straightening in a phone gallery. *Reset* also undoes free size
- **Opacity** (Clip tab; videos, images, color clips — texts have their own in the Text tab): 0–100 %, also for several selected clips. When a main-track clip becomes see-through, Videcutto asks whether to **move all tracks up one and lay a color clip** (canvas background color, as long as the project) **on a new main track** — the old main track keeps its magnet. *No* = the canvas background shows through (not asked again in this project)
- **Colors:** next to every color picker (color clip, text, outline, shadow, box, canvas background) a **hex field** takes codes like `#FF0000` or `F00`, and a **pipette** (eyedropper) button picks a color from the preview: tap it, then tap the spot in the preview (Esc cancels)
- Every change is one undo step (a drag, a slider move or a series of arrow taps); split clips keep their settings
- Color clips can be positioned, sized and rotated too (no crop)

### Canvas
- The Canvas card can be folded to one line (click its title); the line shows the format and background, the state is remembered
- **Format:** 16:9, 9:16, 1:1, 4:5 (Instagram portrait), 4:3, 3:4, 21:9, **Like a video…** (choose which one; by default the first loaded video), **Like a crop…** (choose the clip; follows later changes of that crop, also after splitting the clip) or **Custom** (any ratio, e.g. 3 : 2)
- A new project that starts with a video takes that video's format; an empty canvas starts as 16:9
- **Background** for the space around videos and images that don't match the format: a **color** (default anthracite #293133) or a **blurred** copy of the visible video or image (color clips always use the color)
- The preview draws the canvas exactly like the export and always keeps the canvas ratio

### Export & compression
- **Create video…** below the canvas settings (or `Ctrl` + `E` on desktop) opens the export window with all settings, progress and result, so the editor itself stays uncluttered
- **File name — automatic:** when the export is made from **one video file** (a single clip, or *Selected clip* of a video), the name is the **original file name plus short tags for what changed**: resolution (`720p`, only if it differs from the source), quality (`small`, `standard`, `high`, `4mbps` for a custom bitrate, `25mb` for a max. file size) and frame rate (`30fps`, only if it differs) — e.g. `20261105_175525` → `20261105_175525_720p_small_30fps`. Otherwise it's the project name (`_clip` added for *Selected clip*). The automatic name follows every settings change until you type your own; `.mp4` is added automatically. Your own name is remembered per project
- **▾ next to the name** opens a small box: *Automatic*, *Original*, `…_videcutto`, *Project name*; **add a tag** for the current resolution, quality, frame rate, bitrate, pixel size (`1280x720`) or codec — and, where they apply, `cut` (trimmed), `crop`, `mute`; and *Placeholders…*
- **Naming patterns** (as in JPG75 is Enough): `*` original/project name, `#` running number (`###` = `007`; for batch conversion, a single export is 1), `$Y $M $D $h $m $s` recording date and time (from the metadata, else the file's date), `$R` pixel size, `$P` resolution (`720p`), `$Q` quality, `$F` frame rate, `$B` bitrate. The resulting name is shown under the field — e.g. `$Y$M$D_*_$P` → `20261105_20261105_175525_720p`
- File names:  Characters that Windows, macOS, Linux or Android memory cards don't allow are replaced (`< > : " / \ | ? *`, control characters), leading dots and trailing dots/spaces are removed, reserved Windows names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`9`, `LPT1`–`9`) get a `_`, and names are limited to 120 characters. Some Android browsers ignore the name when downloading; sharing keeps it
- The window can be closed while the video is being created — the button in the editor shows the progress ("Creating video… 45 %") and then "Video ready — download…". Closing the project cancels a running export
- **Resolution** — only sizes that fit the format, e.g. 16:9: HD 1280×720, Full HD 1920×1080 (default), UHD 3840×2160; 1:1: 1080×1080; 4:5: 1080×1350; *Like a video* adds *Source*, *Like a crop* adds *Crop size* (the crop's own pixels, no scaling); plus **Custom** (width and height stay linked to the format). A project that starts with a video smaller than 1080p uses its source size instead of upscaling
- **Quality:** Small / Standard (default) / High — about 0.05 / 0.08 / 0.14 bits per pixel, the resulting Mbit/s are shown in the list (e.g. Standard at Full HD 30 fps ≈ 5 Mbit/s); **Custom bitrate** in Mbit/s; or **Max. file size** in MB
- With *Max. file size*, the resolution is lowered automatically when the bitrate would be too low for it (a smaller sharp picture looks better than a large blocky one) — tick **Keep resolution** to prevent this; the estimate says when it happens
- Phone recordings typically shrink by 70–95 %, similar to what messengers do, but you choose the quality
- **Format:** **MP4** (H.264/HEVC, default), **MOV** (QuickTime; H.264/HEVC, AAC — or uncompressed 16-bit PCM where the browser can't encode AAC), **MKV** (Matroska; H.264, HEVC, VP9 or AV1 with AAC/Opus), **WebM** (VP9, AV1 or VP8 with Opus), **GIF** (no sound, max. 60 s; own size 320–800 px on the longer side, 10–25 fps, loop on/off; per-frame 255-colour palettes with light dithering, unchanged pixels transparent, only the changed rectangle stored), **MP3** / **OGG** (sound only; quality = 96 / 160 / 256 kbit/s, custom bitrate not offered, max. file size works). The codec list follows the format; VP8/VP9/AV1 run in the encoders' fast mode and in up to 4–6 parts at once because they are usually encoded by the processor. Metadata is written into MP4/MOV only
- **Frame rate:** 10, 12, 15, 20, 23.976, 24, 25, 29.97, 30 (default), 48, 50, 59.94, 60 fps, or like the source (max. 60); 23.976/29.97/59.94 are the exact NTSC rates (24000/1001 …). Videos never get more frames per second than their source has
- **Codec:** depends on the format — H.264 (plays everywhere), H.265 (HEVC), VP9, AV1, VP8; codecs the browser can't encode are shown greyed out
- Audio: AAC at 48 kHz stereo; where a browser can't encode AAC (e.g. Chromium on Linux, Firefox), Opus is used automatically and a note is shown
- Estimated output size is shown before exporting; progress with time remaining and a **Cancel** button during export
- **Metadata** (recording date and time zone, GPS place incl. altitude, camera make/model, **camera settings of photos** (ISO, focal length incl. 35 mm equivalent, exposure bias, aperture, exposure time, lens), software, title, description, author — like JPG75 is Enough, nothing is dropped by default): read from phone videos (Android/QuickTime `udta` boxes and Apple `mdta` keys) and photos (EXIF in JPEG, WebP, PNG) when they are added and stored with the project. **Metadata** in the export window shows a short summary; **ⓘ** opens a box with everything that goes into the video, entry by entry, and where it comes from: **Automatic** (the first clip's file that has metadata — the default), **from a chosen file**, **own values** (date/time with *Now*, latitude/longitude with *📍 Here* via the browser's location, title, description, author, camera, software; prefilled from the current choice) or **None** (remove all). *Include the place* can switch off just the GPS location. *Edit own values…* opens the form. **Own values are kept in the project** even while another source is chosen; they are prefilled from the current source only the first time, later only with *Fill from a file*. **🗺 There** takes pasted coordinates (decimal like `37.0889, -8.2278` or 37°05'20"N 8°13'40"W), a full Google Maps / OpenStreetMap link that contains them, or a `geo:` link — no map is loaded from other servers. Short share links (`maps.app.goo.gl/…`) contain no coordinates: in Google Maps long-press the spot and copy the numbers it shows. Lens and 35 mm focal length are written as Apple keys; videos have no standard place for ISO, aperture and exposure time, so those are kept under Videcutto's own keys (`world.michels.videcutto.camera.*`, shown by exiftool and read back by Videcutto — galleries usually don't show camera settings for videos). The video is written with the date in its headers and both the Android (`©xyz`, `©day` …) and Apple (`com.apple.quicktime.*`) entries, so Google Photos, Apple Photos, Windows and exiftool show the right date and place and galleries sort it by the recording date. Other namespaced Apple/Android entries (e.g. `com.android.version`) are copied as they are. The picture is always stored upright, so no rotation flag is needed. The choice is saved with the project
- **Contents list:** files with metadata show their date, 📍 and camera; **tap 🏷** to see a file's metadata (with a *Use for the export* button), **long press 🏷** to use it for the export directly (🏷✓ = the file currently used)
- **Never uses a higher bitrate than the source** (quality presets and max. file size, timelines with videos only): the video bitrate is capped at ~75 % of the source's (scaled to the output resolution and frame rate), and the audio bitrate at the source's. Already strongly compressed videos (e.g. from Instagram or WhatsApp) no longer get bigger — the estimate and the result show a note when exporting won't make a video noticeably smaller. A custom bitrate is used as entered
- Keeps the screen awake while exporting (Wake Lock API, where supported)
- **Whole timeline** (all tracks), **Selected clip** or **Marked area** (see *Mark an area*) — export just one clip or a part without deleting the others. *Selected clip* is greyed out while no clip is selected
- **Create video** starts the export; **Download** the result, or **Share** it directly (e.g. to a messenger) on devices that support sharing files

### Just cut it (start screen) — Beta
- **Own page:** `videcutto.michels.world/just-cut-it` (or `/#just-cut-it`) shows only Just cut it — a drop zone; choosing, dropping or pasting a video opens the cut window. The installed app has it as a **shortcut** (long press on the app icon on Android, right-click on Windows)
- **Trim a video without re-encoding** — the picture and sound are copied as they are, so it takes seconds even for very big files (tens of GB) and the quality stays exactly the same. No project is created
- Choose a video (MP4, MOV, M4V, **MKV, WebM, AVI, FLV**); drag the start and end handles, use *Start here* / *End here* at the playhead, or the arrow keys (start: previous/next keyframe; end: 1 s, with Shift 10 s). Play the selection with ▶
- The **start can only lie on a keyframe** (phones write one every 1–2 s): the start handle snaps to them and a note shows where the cut really begins. The **end is exact**
- **Several parts** (optional): ＋ adds a part at the playhead, tap a part to edit it, the trash can removes it; each part becomes its own file `name_cutit_part01.mp4` …, by default all in **one ZIP** (`name_cutit.zip`)
- MKV and WebM stay MKV / WebM (`name_cutit.mkv`): all codecs are copied as they are (H.264, HEVC, VP9, AV1, AAC, Opus, AC-3, FLAC …) with **every track** (all sound tracks, subtitles), plus date, title and tags; **chapters** are moved onto the cut (those outside it are dropped). The preview needs a browser that can play the file; cutting works anyway. Files with an index (Cues — nearly every finished MKV) open at once, whatever their size
- **Save: Video / Sound only** — *Sound only* copies just the sound out of the video, also without re-encoding. Sound has no keyframes, so **start and end are exact**. With several sound tracks (languages, commentary) a list shows each one (language, name, codec, channels; the info line under the title says how many sound tracks there are) — switch on one or several; each becomes its own file `name_cutit_sound2_ger.ac3` …, several files by default in **one ZIP**. Works with *Several parts* too (one file per part and track). The file type follows the codec: AAC → **M4A**, MP3 / MP2 / AC-3 / E-AC-3 / DTS / TrueHD → the plain stream (`.mp3`, `.ac3` …), Opus → **.opus**, FLAC → **.flac**, uncompressed sound and all AVI sound → **WAV** (cut to the sample); other codecs (Vorbis, ALAC …) stay in a sound-only MKA / WebM / MOV. Usually faster than cutting the video, since only the sound is written (MP4: only the sound is read)
- **Sound files** can be cut too, also without re-encoding: MP3, MP2, M4A / M4B (AAC, ALAC), AAC, OGG (Vorbis, Opus, FLAC), Opus, WAV (also RF64), FLAC, AC-3, E-AC-3, DTS, AIFF, MKA and sound-only WebM. The result keeps the format (AIFF becomes WAV; MKA / WebM: file type by codec as above). Start and end can be anywhere: exact to the sample for WAV, AIFF and Opus files, otherwise to the sound frame (mostly 20–30 ms, FLAC up to 0.1 s). Tags and cover stay in MP3, M4A, FLAC and OGG. Browsers can't play every format (AC-3, DTS, AIFF, ALAC …): then there's no preview, cutting works anyway. Not supported: WMA, AMR, Speex
- **Sound file as a video** — *Save: Video (black picture)* puts the sound, copied as it is, into a video with a black 1280×720 picture, for places that only take videos. The picture is written directly as a few bytes per frame instead of being encoded, so two hours take a second or two and add about 8 MB. MP4 for MP3, AAC, ALAC, FLAC, AC-3 and Opus; MOV for uncompressed sound; MKV for Vorbis and DTS
- **AVI and FLV** stay AVI / FLV. AVI is written as AVI 2.0 (OpenDML) with an old-style index too, so cuts over 1 GB work and old players still find their way; FLV gets fresh metadata (length, size, keyframe table for seeking). FLV with H.265/AV1/VP9 (*Enhanced FLV*, e.g. from OBS) is kept as it is. Uncompressed sound in AVI is cut to the sample
- Browsers can't play AVI and FLV, so Videcutto builds the preview itself: **H.264 / H.265** are repacked into MP4 in memory and play normally (with AAC/MP3 sound, other sound plays alongside where possible); **MJPEG** (old cameras) shows the pictures one by one with the sound; for **Xvid/DivX** and other old codecs there's no picture, but you hear the sound. A note under the title says what the preview can do
- One part is saved as `name_cutit.mp4` — on desktop Chrome/Edge straight into a file you choose (no copy in memory), elsewhere as a download (written to the browser's private storage first, removed again afterwards). All metadata of the original (date, place, camera) is kept
- Progress and **Cancel**; the screen stays awake. Reading a big video can be cancelled too; the preview only loads what it needs
- Tap **or drag** on the bar to move the playhead (red line)

### Share to Videcutto (installed app)
- The installed app appears in the phone's **share menu**: share videos, images or sound from the gallery or another app to Videcutto. It opens and asks what to do: **New project**, **Add to "last project"**, **Just cut it** (one video or sound file) or **Batch convert** (videos)
- The shared files are handed from the app's service worker to the page as they are — no copy is made, so even multi-GB videos arrive at once

### Batch convert (Menu → Batch convert…)
- Shrink or convert **many videos at once** with the same settings — independent of the projects, nothing is added to a timeline
- Choose videos (or drop them onto the window); each is checked right away (unsupported files show why) and listed with size, length, resolution, the estimated result and the file name it will get; ✕ removes it from the list
- Settings: **resolution** as a maximum (like the source, 2160p, 1080p, 720p, 480p — the short side; each video **keeps its own format**, portrait stays portrait, nothing is enlarged), **quality** (Small / Standard / High / custom bitrate / max. file size per video), **frame rate**, **codec** (H.264, HEVC where supported), **sound** (keep / remove), **metadata** (keep all / keep without the place / remove all)
- **File names:** automatic = original name + what changed (as in the export window, e.g. `20261105_175525_480p_small`), or a **pattern** with the same placeholders (`*`, `#` running number, `$Y$M$D_$h$m$s` recording date, `$P`, `$Q`, `$F`, `$B`, `$R`); ▾ offers ready patterns (`*_videcutto`, `$Y$M$D_$h$m$s`, `*_$P_$Q`, `Video_###`) and placeholders to add; an example is shown below. Equal names get `_2`, `_3`
- **Keep the original if the result would be bigger** (on by default) — already strongly compressed videos aren't made worse for nothing
- Saving: **one ZIP file** at the end (default), or each video is **downloaded** as soon as it's done (the browser may ask once to allow multiple downloads), or — in Chrome/Edge on desktop — **into a folder** you choose once
- Progress per video and overall, **Cancel** at any time; the screen is kept awake. Finished videos leave the list when the window is closed
- Runs one video after the other with the same engine as the export (WebCodecs); not at the same time as creating a project video

### Layout (Menu → View)
- **Wide layout** (automatically from about 1200 px window width, also outside fullscreen): preview on the left, clip/track panel, canvas and *Create video…* in a column on the right, timeline across the full width below; the page itself doesn't scroll and the timeline gets all the remaining height. In fullscreen it uses the whole screen without margins
- **Classic layout:** everything in one column (as on phones)
- **View** in the menu: Layout *Auto / Wide / Classic*; arrangement *Balanced*, *Large preview* or *Large timeline*; **Reset panel sizes**
- The borders between preview and right column and between top and timeline can be dragged; sizes are remembered, double-click a border to reset
- **Pin the preview** (pin button in the preview's corner, classic layout / phones): preview and playback controls stay at the top while you scroll through the panels; on phones the pinned preview is a bit smaller. Remembered
- Optional **media column** on the left (View → *Contents as a column on the left*): the Contents list moves there and stays open

### Frame snapshot
- The **camera button** in the top left corner of the preview box takes the current frame as a **PNG in the size of the created video** (all tracks, texts and animations as they appear at that moment) and asks: **Copy to clipboard**, **Save as file** or (phones) **Share…**. File name: `vcshot_` + date and time of the snapshot, e.g. `vcshot_20261126_193456.png`
- The **pin** sits in the top right corner of the preview box (classic layout / phones)

### Playback
- **◀ ▶ next to Play** step exactly **one frame** (at 30 fps that's 0.033 s, so the hundredths display jumps by 3). **Hold** them: after one second ▶ plays at normal speed until you let go, ◀ runs backwards in real time
- **Comes back by itself:** after switching apps or a long screen-off, the browser may drop the loaded videos (or the access to a working copy). Videcutto checks this when it's visible again and loads them anew — no reload needed

### Notes button (⚠)
- Instead of permanent hint texts, a small amber **⚠** button appears next to the time only when there's something to know; a click shows the note(s): the preview really stuttered (detected while playing), three or more videos play at once, or amplified sound had to be limited in the preview

### General
- Dark mode by default, light mode via the menu
- Menu with theme toggle, View, Settings, **Help & shortcuts** and About; fullscreen toggle in the header
- **Help & shortcuts:** a short guide in collapsible sections — getting started, timeline & editing, tracks & overlays, crop/position/rotate, canvas & creating the video, saving & other devices, and (desktop only) the keyboard shortcuts. Small **?** buttons in the track settings, the clip panel and the *Create video* window open the matching section; `?` opens it on desktop
- Mobile-first layout; the editor gets more width on desktop screens
- Installable as an app (PWA) and works offline after the first visit
- **Back button** (phones): first closes an open window, then goes from the editor back to the start screen; on the start screen of the installed app it asks *Close Videcutto?* — pressing back once more closes it. In a browser tab, back from the editor returns to the start screen. Start screen and editor are separate history entries, added only during a tap or key press (browsers skip entries added without one)
- You're warned before a reload throws away your timeline

## Hints shown in the app

- **HEVC videos** (e.g. iPhone "High Efficiency") can't be decoded by every browser (Firefox, some Linux setups). The app tells you so instead of failing silently — use Chrome, Edge or Safari, or record in "Most compatible" (H.264).
- **Preview stutter:** the app notices when the preview has to wait for or re-sync videos repeatedly and shows a note (⚠); with three or more videos playing at once a note warns that slower devices may stutter. The exported file is not affected.
- Sound that can't be decoded, unsupported files and audio fallbacks are reported with a short message.

## How it works

Videcutto is vanilla HTML/CSS/JS. The only third-party code is **lamejs** (`vendor/lame.min.js`, LGPL — see `vendor/lamejs-LICENSE.txt`), the MP3 encoder, loaded only when an MP3 is created (browsers can't encode MP3 themselves); it may later be replaced by an own encoder.

- **`js/formats/mp4.js`** — a small ISO-BMFF demuxer and muxer. The demuxer reads only the `moov` box (plus the `moof` boxes of fragmented files, whose `trun` entries are turned into ordinary sample tables) and the exact byte ranges of the samples it needs (via `Blob.slice()` with an 8 MB read window), supporting H.264, HEVC, VP9 and AV1 video, AAC and Opus audio, rotation metadata and edit lists. The muxer writes a "fast start" MP4 (moov before mdat, interleaved in 0.5 s chunks, 64-bit offsets for files > 4 GB).
- **`js/render.js`** — the export engine and the shared drawing code (`clipLayout` / `drawClip` / `composite`: crop, size, anchor + offset, rotation and flip, track opacity and layering, used identically by preview and export). The export walks a fixed frame grid: for every output frame it looks up the visible clip of each track, takes the matching frame from a forward-decoding **WebCodecs** reader per video clip (`VideoDecoder`, hardware-accelerated where available, started at the nearest keyframe), composites all tracks bottom to top onto a canvas (background color or blur from the main track) and encodes it with `VideoEncoder`. Everything waits on the codecs' events (`output`, `dequeue`) rather than on timers; each reader decodes a few frames ahead in its own loop, and readers of clips that start within 1.5 s are opened early so the frames from the keyframe to the in-point are already decoded at the cut. Audio is encoded at the same time as the picture. Longer videos (from 20 s / 120 s) are split into 2–3 parts that are encoded at the same time, each starting with a keyframe, and joined in order (differing SPS/PPS are carried in-band); if a part fails the export falls back to one part. Audio of all audible clips is decoded, resampled to 48 kHz stereo, mixed per track volume in 0.1 s blocks (clamped) and encoded with `AudioEncoder`; silence fills the gaps so audio and video stay in sync.
- **`js/project.js`** — persistence: the projects in IndexedDB (`project:<id>`), shared/duplicated working copies with reference checks, working copies in the Origin Private File System, file handles of originals on desktop. `js/formats/mp4.js` provides the lossless range copy (`remuxRange`) used for trimmed working copies: it copies the samples from the keyframe before the in-point, keeps the original sample descriptions and rotation, and streams straight to storage without holding the video in memory.
- **`js/app.js`** — the UI: file and clipboard loading, pre-trim dialog, timeline, canvas and export settings, clip panel, undo/redo and the preview. The preview draws onto a `<canvas>` with the same compositing code as the export. A pool of `<video>`/`<audio>` elements supplies frames and sound — one per clip playing at the playhead plus the clips starting within the next 1.5 s (preloaded). Playback never stops: a wall clock always runs, and the bottom-most playing video drives the playhead as long as it keeps up (the clock slowly follows it). If it falls behind or gets stuck, the clock carries on and the video is re-synced in the background; only right after Play or a jump the preview waits up to ½ s for loading. Other elements follow by slightly changing their playback rate and are only re-positioned when they drift more than 0.5 s. When the preview stutters, the ⚠ note names the reason (which video couldn't keep up, had to be re-synced or loaded too slowly). Volumes above 100 % use Web Audio; if no sound arrives that way (some setups), the preview falls back to plain elements at most 100 % and says so.

The preview uses the browser's native `<video>` decoding; the export uses WebCodecs, so what plays in the preview and what can be exported is decided by each browser's codec support.

## Files

Files whose address is fixed (page, service worker, manifest, hosting settings) are at the repo root; `js/formats/` holds the readers and writers of the file formats.

- `index.html` — markup
- `css/style.css` — all styling
- `js/app.js` — UI logic
- `js/preview.js` — *Just cut it* preview: the browser's own player, or for AVI/FLV repacking into MP4, MJPEG pictures and sound
- `js/soundcut.js` — *Just cut it*, sound only: lists the sound tracks and copies one into a file of its own (M4A, plain stream, Ogg Opus, FLAC, WAV, MKA, MOV)
- `js/render.js` — WebCodecs export engine
- `js/track.js` — follows a point through a video (*Keep a point in place*)
- `js/meta.js` — EXIF reader for photo metadata (date, GPS, camera)
- `js/project.js` — autosave, working copies and file handles
- `js/formats/mp4.js` — MP4/MOV demuxer and muxer, incl. reading/writing metadata (date, place, camera); MOV with uncompressed sound
- `js/formats/mkv.js` — Matroska / WebM writer (EBML, clusters per keyframe, cues) and reader for *Just cut it* (block index, lossless copy of a range)
- `js/formats/avi.js` — AVI reader (OpenDML / idx1 index or scan) and writer (AVI 2.0 with idx1) for *Just cut it*
- `js/formats/flv.js` — FLV reader and writer (incl. Enhanced FLV, AMF0 metadata) for *Just cut it*
- `js/formats/ogg.js` — Ogg Opus writer (OGG export; single pages and packets for *Just cut it* sound)
- `js/formats/audio.js` — readers for plain sound files (MP3, AAC, AC-3, DTS, FLAC, WAV, AIFF, Ogg) for *Just cut it*
- `js/formats/black.js` — a black H.264 picture written without an encoder (*Just cut it*: sound file as a video)
- `js/formats/gif.js` — animated GIF writer (median-cut palettes, dithering, LZW)
- `js/formats/zip.js` — streaming ZIP writer/reader for project files
- `vendor/lame.min.js` — lamejs MP3 encoder (LGPL), loaded on demand
- `fonts/` — built-in fonts (WOFF) and their licenses
- `icons/` — `logo.svg`, `og-image.png` (link preview, 1200×630), `favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon.png`, `android-chrome-192x192.png`, `android-chrome-512x512.png`
- `sw.js` — service worker (offline, stale-while-revalidate)
- `manifest.json` — PWA manifest
- `netlify.toml` — security headers (no `Permissions-Policy` on purpose)
- `favicon.ico` — at the repo root for crawlers
- `CHANGELOG.md` — version history

## Browser support

Requires WebCodecs: current **Chrome / Edge** (best support, incl. HEVC on most devices), **Safari 17+** and **Firefox 130+**. Firefox can't decode HEVC videos. Fragmented MP4 files (some screen recorders) and WebM/MKV input aren't supported yet in the editor (*Just cut it* reads MKV, WebM, AVI and FLV).

## Privacy

Videos are processed only on your device and never leave it. No tracking, no cookies, no third-party requests. `localStorage` is used only for the theme, settings and the last export settings; the project and working copies of your videos are kept in the browser's private storage on your device (IndexedDB / Origin Private File System) until you delete the project.
