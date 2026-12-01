# Mole

A proof of concept that draws a metro tunnel (or a bus route) in 3D from a
phone's accelerometer and gyroscope only (no GPS underground). Fix the phone in the car, calibrate at a
station, and the app draws the route as the train moves.

## How it works

Integrating raw acceleration twice drifts by hundreds of metres within a minute, so
the tracker (`js/tracker.js`) leans on what a heavy rail vehicle gives for free:

- **No sideslip.** Speed is along the car's axis only. That axis is learned from the
  first departure (the principal direction of horizontal acceleration).
- **Stops are zero-velocity updates.** At every stop the speed is exactly 0, so the
  accelerometer bias for the segment is solved for and the whole segment is
  re-integrated. Pitch drift is corrected against gravity measured at the stop.
- **Heading and grade come from the gyroscope**, integrated as a full 3D
  attitude (not the magnetometer, which is useless next to traction motors).
  The full rotation matters: in canted curves part of the turn shows up on the
  phone's pitch axis. Gravity measured at every stop pins the pitch there, and
  the elevation profile (relative to the start) is drawn in the summary.
- **Sensor conventions differ between phones.** iPhone Safari reports the
  accelerometer with the opposite sign to the spec and the gyro axes in another
  order (found by checking real rides against the metro line map). A one-time
  sensor check on the setup screen measures them: the phone held upright,
  screen facing you (the spec says y = +9.8), then laid flat screen up. The
  known pose gives the accelerometer sign; propagating gravity through the turn
  with each gyro hypothesis gives the axis order and sign. Without the check
  the page falls back to guessing from the user agent.
- **Gyro axis order is detected automatically.** Browsers have disagreed on how
  `rotationRate.alpha/beta/gamma` map to device axes.

While moving, the line is provisional (white). At each stop it is replaced by the
corrected segment (amber tube) and a platform marker.

On synthetic rides (`node test/tracker.test.mjs`) segment lengths come out within
about 0–9 % and the stop positions drift 2–8 % of the distance travelled. Real
rides will be worse; that is what the recordings are for.

## Bus and tram modes

Pick **Bus** or **Tram** on the setup screen. The tram profile sits between the
metro and the bus: rails (no sideslip, smoother runs) but tight junction curves,
traffic lights and hills; GPS is recorded the same way. With **Bus**, the tracker uses a bus profile (sharper
turns, harder braking, shorter stops, stops on hills up to ~8 %, steeper grades)
and the page records GPS alongside the motion sensors. GPS is not used for the
route itself: it is drawn as a blue reference line next to the sensor track, and
the summary lists each segment's GPS length and the sensors' error against it.
The GPS track is rotated to match the sensor track at the first stop, since the
sensors have no compass heading.

On synthetic bus rides (`BUS_OPTS` in `js/sim.js`) segment lengths come out
within about 0–10 %; the worst case is a segment with a hill in the middle,
because the grade inside a segment is interpolated between the two stops.

## Transfers (Pause / Resume)

Changing lines mid-ride: tap **Pause** at the station, walk to the next train
with the page open, fix the phone there and tap **Resume** while it stands.
While paused the phone's attitude is carried by the gyro (with a slow tilt
correction from gravity), so when the new line's forward axis is learned at
its first departure, its heading is known in the same frame as the old line.
On synthetic transfers (a 120° detour on the way, the phone swinging, up to a
5 min walk) the new line points within ~5° of the truth. If the screen went
off during the walk, the rotation is lost; on the metro the new line is then
turned to match the map at its first station (see Station data), elsewhere its
direction is a guess. The walking distance and the height change (escalators)
are not measured: the new line starts where the old one paused, marked
*transfer*. Pause and resume are stored as marks in the recording, so replays
reproduce them.

## Vehicles

Everything that differs between kinds of vehicle lives in `js/vehicles.js`,
one object per vehicle:

- `tracker`: algorithm tuning layered over the tracker's defaults (stop and
  departure thresholds, how strong a push must be to teach the forward axis,
  grade and speed limits, how fast a turn may be before it counts as the phone
  being picked up);
- `gps`: record GPS as a reference track;
- `stops`: `'stations'` numbers every standstill (metro); `'confirm'` shows
  standstills as unnumbered halts, lights and crossings included, and the rider
  marks the real stops after the ride (bus, tram). Every standstill still resets
  the speed drift either way;
- `copy`: the setup-screen texts (`data-copy` keys in `index.html`);
- `demo`: the synthetic route behind *Demo ride*.

Adding a vehicle is adding an object there; the vehicle switch, setup texts,
ride view and demo pick it up.

## Station data (Prague)

`data/prague.json` lists lines A, B and C in order with coordinates (from
Wikidata, CC0) and the depth of each platform below the terrain (middle of the
platform), taken from the station pages of [metroweb.cz](https://metroweb.cz/metro/)
(Tomáš Rejdal), Wikidata where missing. Depths are known for 55 of 61 line
stations; the four newest stations of line A, Prosek and Střížkov are still
missing. Transfer stations differ a lot between lines (Můstek A 29.3 m / B
40.3 m, Muzeum A 34 m / C 10 m, Florenc B 39 m / C 9.35 m), which is what a
transfer needs.

On a metro ride the page names the stops. The matcher keeps every reading
of the ride that still fits (which line, which station, which way) and scores
each one:

- how far each measured stop-to-stop distance is from the expected gap
  (straight line x 1.1), as |log(measured / expected)|;
- how well the drawn shape fits the map. The drawing may be rotated as a whole,
  but the angle between drawn and real station-to-station bearings must stay
  the same from hop to hop. The sensors measure turns to within ~8°, so this
  rules out most look-alike gap patterns;
- a cost for a stop in the tunnel (a red signal: much shorter than the gap; it
  still resets the speed drift) and for a pause that isn't a change of line.

A start station from the last GPS fix before going underground (or picked by
hand) narrows the readings from the start. Without one, the page finds the
line by itself: on the real rides Jinonice -> Florenc and Jinonice -> Můstek ->
Muzeum -> Florenc, every station was named by the fourth stop without any
start, and the earlier stops were named afterwards. Names are shown only once
no reading within a margin disagrees.

At a transfer (Pause / Resume) the readings branch onto the station's other
lines. The track moves up or down by the difference in platform depths, drawn
as a vertical link. Once the new line reaches a station, it is turned about the
transfer so that its stations fall the way the map has them. The rotation of
the whole drawing is taken from the first line. The walk is where the heading
is weakest: on the real three-line ride the screen went off on the first walk
(line A came out 89° off before the turn), and the gyro carried the second walk
to within 19°.

The same site's technical data also tunes the metro profile: running tracks
are at most 40 ‰ (so pitch is capped at 2.5°) and station tracks at most 3 ‰
(a stop that seems tilted means the phone moved). Its longest gap between
stations, Smíchovské nádraží – Radlická at 2240 m, came out at 2315 m on a
real ride.

## Vehicle models

The vehicles on screen are procedural low-poly models built in `js/models.js`
(a metro car, a three-section tram and a city bus, sized in metres). A
vehicle's entry in `js/vehicles.js` can also point at glTF files instead
(`model: { parts, front, scale }`); they are loaded with three.js' GLTFLoader
and replace the procedural model once loaded.

Riders can load their own model too: under the vehicle switch, **Load .glb**
takes a binary glTF file, which is kept in the browser (IndexedDB) and works
offline. A turntable preview shows it with an orange arrow at the front; **Turn
90°** fixes a file whose front faces another way, and **Length** scales it
uniformly to the real size (19 m metro car, 31 m tram, 12 m bus by default).
A file that doesn't load is dropped and the built-in model is used; **Use
built-in** goes back to it at any time.

## Freehand (experiment)

`freehand.html` (linked from the start screen) is a separate proof of concept.
The phone works like a pencil, drawing a glossy pipe that stays in the room,
over the camera picture (`js/freehand-path.js`). The pencil's tip is 30 cm in
front of the camera, and it moves only when the phone does:

- **Turning** the phone swings the tip. The browser's fused
  `deviceorientation` gives the camera's attitude.
- **Moving** the phone moves the tip with it. The hand's movement is measured
  stroke by stroke:
  - a stroke starts when the gravity-free acceleration (`devicemotion`)
    rises;
  - it is turned into the room's frame and integrated twice;
  - when the phone is still again, its velocity must be zero, so the velocity
    error found then is taken off the whole stroke as a constant bias. This is
    the zero-velocity trick the metro tracker uses at stations.
- **Sign check:** the sign of the platform's acceleration (flipped on iPhone)
  comes from gravity, which must point down.
- **Held still,** nothing moves. In the tests a 32 cm stroke with a
  0.05 m/s² sensor bias comes out at 32.4 cm and stays put afterwards.
- **Long strokes drift more:** the error grows with the square of the stroke's
  length in time. A stroke is closed after 6 s.

Smoothing and drift limits:

- The tip runs through a One Euro filter. It smooths heavily while the tip
  moves slowly (hand tremor, sensor noise) and hardly at all in a fast stroke,
  so there is no lag. Points are at least 12 mm apart, close to the pipe's
  radius: closer, noisy points bend the tube tighter than its own radius and
  fold it through itself.
- A stroke longer than 1.5 s isn't a hand gesture (a moving train, a walk), so
  its velocity fades with a 0.5 s time constant. In a simulated shaking
  carriage this halves the drift.

The pipe is one continuous glass tube, built here rather than with
TubeGeometry. Its cross-section is carried from point to point by parallel
transport, so it never twists or jumps where mesh chunks meet. Its ends are
closed with outward half spheres of its own radius.

A sharp jerk of the hand inflates the pipe into a ball there. A drawing
stroke stays under ~5 m/s², while a flick reaches 15-40, so the trigger is
12 m/s² of gravity-free acceleration. The ball goes where the tip was at the
jerk's peak, sized by the peak: 3 to 5 pipe radii. It swells in about 0.4 s,
a little past full size and back, and then the pipe carries on as before.
Its profile is a sphere merged into the tube by a smooth union, so there is
no seam. The rings there are finer, and their normals lean with the
changing radius. In playback a ball swells at the same moment of the video.

The glass refracts the camera picture. The video is also fed to WebGL as a
texture, mapped exactly as the `<video>` under the canvas is cropped, and the
tube shows it shifted along its surface normal: a little across the middle,
more towards the edges (screen-space refraction). Studio reflections and
highlights go on top. Without a camera picture the glass is plain
transparency, denser towards the edges.

**Export video** (in playback) plays the clip from the start once and
records the canvas into a video file with `canvas.captureStream(30)` and
MediaRecorder (mp4/H.264 where supported, else webm, 8 Mbit/s). The file
holds the camera picture, the pipe and the balls, and the clip's sound, but
not the buttons:

- **Sound:** Safari can't capture a `<video>`'s sound directly. So the sound
  is routed through Web Audio, to the speakers and to a stream that the
  recorder takes.

- **Frame:** the canvas renders at 1080×1920 (1920×1080 for landscape video),
  shown letterboxed on screen meanwhile.
- **Background:** the camera picture is drawn as a WebGL background, with
  the same cover crop as on screen.
- **Orbit:** the view can be turned during the export, and that goes into
  the file.
- **Saving:** **Save video** opens the share sheet (on iPhone, *Save Video*
  puts it in Photos), or downloads the file where there is none. The share
  sheet only opens from a tap, hence the separate button.
- **Safari:** the renderer keeps `preserveDrawingBuffer`, because Safari can
  hand `captureStream` blank WebGL frames without it.

Dragging on the picture detaches the view from the phone. The view starts
from exactly the frame on screen, with no jump and the horizon's tilt kept:

- drag to turn the view about the drawing in the middle of the frame (or the
  pencil's tip if there is none), pinch to zoom, two fingers to move it;
- the drawing keeps growing, live, while recording and in playback;
- an amber pyramid shows where the phone is;
- **AR view** goes back to the camera's view.

**Record** saves the camera video with the microphone's sound (MediaRecorder:
mp4 on iPhone, webm elsewhere; silent if the microphone is refused) and the
sensor samples to IndexedDB. Live, the picture plays muted, so there is no
echo; clips play back with their sound. **Play** plays the video and
rebuilds the pipe from the samples on the video's clock, so seeking works too.
Without a camera only the movements are recorded and play over black. The
camera's field of view is assumed (65° across the long side), which is typical
for a phone's main camera. From the console, `moleFreehand.freeCamera = true`
detaches the 3D camera to look at a drawing from outside.

## Run it

It is a static site with no build step. Sensors need HTTPS (or `localhost`).

- **GitHub Pages:** Settings → Pages → *Deploy from a branch* → pick the branch,
  folder `/ (root)`.
- **Locally:** `python3 -m http.server`, then open `http://localhost:8000`
  (sensors only work on a phone, so use the demo ride on a desktop).

Open the page **before** going underground: a service worker keeps it working
offline.

## Recordings

Every live ride is saved to IndexedDB in chunks while recording, and can be
exported as JSON (raw samples `[t_ms, ax, ay, az, alpha, beta, gamma]`) and
replayed through the algorithm with *Open recording*.

## Files

- `js/tracker.js`: dead reckoning, stop detection, ZUPT segment correction
- `js/sim.js`: synthetic metro ride generator (demo and tests)
- `js/scene.js`: three.js view (tunnel tubes, platforms, follow and orbit cameras)
- `js/models.js`: procedural vehicle models, and loading glTF models when a vehicle names files
- `js/sensors.js`: DeviceMotion, iOS permission, screen wake lock
- `js/vehicles.js`: per-vehicle tuning, behaviour, texts and demo routes
- `js/sensorcheck.js`: one-time sensor check (accelerometer sign, gyro axes)
- `js/stations.js`: station network, nearest station, stop naming and transfers
- `data/prague.json`: Prague lines, stations, coordinates and platform depths
- `js/gps.js`: GPS reference track for bus mode (local metres, alignment, distances)
- `js/store.js`: IndexedDB storage of rides
- `js/app.js`: UI flow (setup and calibration, ride, summary, replay)
- `vendor/`: three.js r160 and OrbitControls, vendored for offline use

## Backlog

- Ground elevation over each station (a terrain service, fetched on the phone)
  to pin the whole elevation profile, not only transfers.
- The walking part of a transfer: steps and heading for the horizontal path.
- Snap the track to the real line geometry (OpenStreetMap).
