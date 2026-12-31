# Planetary Screen Saver

A Windows screen saver with eight space scenes, from a working solar system with rockets to a black hole.

## Install

1. Download `PlanetarySim.scr` from [the download folder](https://github.com/GreenBlueFish/Planetary_Screen_Saver/raw/main/download/PlanetarySim.scr).
2. Put it somewhere it can stay, because Windows runs it from there.
3. Right-click it and choose **Install**.

Windows may warn about an unknown publisher, because the file isn't signed. Choose **More info**, then **Run anyway**.

It needs Windows 10 or 11 and the Microsoft Edge WebView2 Runtime, which Windows 11 includes.

**Settings** in the Windows screen saver dialog lets you pick the scenes, switch between a quiet mode (low-power GPU, 30 fps, the default) and a smooth one (fast GPU, 60 fps), and show scene names. If something goes wrong, look in `%LOCALAPPDATA%\PlanetaryScreenSaver\log.txt`.

To see the simulation without installing it, open `Planet_Sim/index.html` in a browser.

## Build it yourself

You need [Go](https://go.dev/dl/) 1.23 or newer.

```powershell
go build -trimpath -ldflags "-s -w -H windowsgui" -o PlanetarySim.scr .
```

GitHub also builds and tests it on every push. Pushing a tag such as `v1.0` also makes a release with the file attached. The copy in `download` is not updated automatically, so replace it when you change something.

## Scenes

- **Solar system**: planets at their real positions for today's date, from JPL mean orbital elements, plus the asteroid belt, Kuiper belt and comet Encke. The camera tours the planets while rockets launch one at a time, about 90% from Earth, 8% from the Moon and 2% from Mars.
- **Three-body problem**: known repeating orbits, and random chaotic systems with a near-identical ghost copy that drifts apart.
- **Asteroid field**: a flight between 2,600 tumbling rocks near a ringed giant.
- **Supernova**: a red supergiant collapses, explodes and leaves a glowing remnant.
- **Pulsar**: a spinning neutron star with its magnetic field and two sweeping beams.
- **Voyager 1**: a 3D model of the probe leaving the Sun behind, with its current distance in the caption.
- **Galaxy collision**: 26,000 stars pulled around by two moving cores.
- **Black hole**: light paths bent by gravity, traced per pixel.

### What's real and what isn't

- The asteroid field is packed far tighter than any real belt, where you would rarely see two rocks at once.
- The supernova plays years to centuries of change in about a minute. The pulsar is slowed down so you can see it turn.
- Voyager's shape is simplified but built to roughly real size. Its distance is an estimate from its known speed, and it is lit much brighter than it would be out there.
- Flights between planets follow real orbits, solved between where the planets actually are on the launch and arrival dates. Rockets usually wait until the planets line up well.
- Slingshots (pink) go past Venus or Jupiter. The speed relative to that planet matches on the way in and out, and the turn is one its gravity could make. The corner is rounded and drawn wide of the planet so you can see it.
- Earth-Moon trips are drawn by eye and have no path line, because the Moon is drawn much closer than it really is.
- Planet sizes and distances are compressed so everything is visible, and moons orbit on their own slower clock.
- Earth, the Moon, Mercury, Mars, Jupiter, Saturn, Uranus and Neptune use real maps. Venus is plain cloud, which is how it looks from space. Earth's clouds and the other moons are made up.

## Files

- `Planet_Sim/space-sim.js`: the whole simulation, no UI and no dependencies
- `Planet_Sim/earth-map.js`, `Planet_Sim/planet-maps.js`: the map images. Optional, but without them the surfaces are invented
- `Planet_Sim/index.html`: browser demo with controls
- `Planet_Sim/saver.html`, `Planet_Sim/settings.html`: what the screen saver shows full screen, and its settings window
- `main_windows.go`: the Windows program that shows those pages, with everything built in
- `test/smoke.ps1`: runs the screen saver on Windows and checks that it draws and closes properly

## Using the simulation in your own page

```html
<canvas id="c" style="position:fixed;inset:0;width:100%;height:100%"></canvas>
<script src="Planet_Sim/earth-map.js"></script>
<script src="Planet_Sim/planet-maps.js"></script>
<script src="Planet_Sim/space-sim.js"></script>
<script>
  new SpaceSim(document.getElementById('c'), { scene: 'solar', cycle: true }).start();
</script>
```

The options and methods are listed at the top of `Planet_Sim/space-sim.js`. It lowers its own resolution if the machine can't keep up.

## Demo controls

Drag to look around, scroll to zoom, `1` to `8` to pick a scene, space to pause, `F` for full screen.

## Image credits

- Earth: NASA Blue Marble and Black Marble imagery, resized, taken from the `three-globe` package.
- Moon and other planets: [Solar System Scope](https://www.solarsystemscope.com/textures/) (INOVE), based on NASA data, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Resized, with color saturation lowered on Mars and Neptune.
