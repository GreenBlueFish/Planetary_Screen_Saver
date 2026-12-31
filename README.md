# Planetary Screen Saver

A WebGL2 space simulation meant to be dropped into a screensaver. It is not packaged as one yet.

Open `Planet_Sim/index.html` in a browser to run it. There is nothing to install or build.

## Scenes

- **Solar system**: planets at their real positions for today's date, from JPL mean orbital elements, plus the asteroid belt, Kuiper belt and comet Encke. The camera tours the planets while rockets launch, about 90% from Earth, 8% from the Moon and 2% from Mars.
- **Three-body problem**: known repeating orbits, and random chaotic systems with a near-identical ghost copy that drifts apart.
- **Galaxy collision**: 26,000 stars pulled around by two moving cores.
- **Black hole**: light paths bent by gravity, traced per pixel.

### What's real and what isn't

- Flights between planets are real orbits, solved between where the planets actually are on the launch and arrival dates. Launches from Earth to Mars wait for a workable window.
- Slingshots (pink) go past Venus or Jupiter. The speed relative to that planet matches on the way in and out, and the turn is one its gravity could make. The bend is drawn wide of the planet so you can see it.
- Earth-Moon trips are drawn by eye, because the Moon is drawn much closer than it really is.
- Planet sizes and distances are compressed so everything is visible, and moons orbit on their own slower clock.
- Earth, the Moon, Mercury, Mars, Jupiter, Saturn, Uranus and Neptune use real maps. Venus is plain cloud, which is how it looks from space. Earth's clouds and the other moons are made up.

## Files

- `Planet_Sim/space-sim.js`: the whole simulation, no UI and no dependencies
- `Planet_Sim/earth-map.js`, `Planet_Sim/planet-maps.js`: the map images. Optional, but without them the surfaces are invented
- `Planet_Sim/index.html`: demo page with controls

## Using it in a screensaver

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

Drag to look around, scroll to zoom, `1` to `4` to pick a scene, space to pause, `F` for full screen.

## Image credits

- Earth: NASA Blue Marble and Black Marble imagery, resized, taken from the `three-globe` package.
- Moon and other planets: [Solar System Scope](https://www.solarsystemscope.com/textures/) (INOVE), based on NASA data, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Resized, with color saturation lowered on Mars and Neptune.
