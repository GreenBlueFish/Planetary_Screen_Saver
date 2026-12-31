# Planetary Screen Saver

A WebGL2 space simulation meant to be dropped into a screensaver. It is not packaged as one yet.

Open `Planet_Sim/index.html` in a browser to run it. There is nothing to install or build.

## Scenes

- **Solar system**: planets at their real positions for today's date, from JPL mean orbital elements, plus the asteroid belt, Kuiper belt and comet Encke. The camera tours the planets.
- **Three-body problem**: known repeating orbits, and random chaotic systems with a near-identical ghost copy that drifts apart.
- **Galaxy collision**: 26,000 stars pulled around by two moving cores.
- **Black hole**: light paths bent by gravity, traced per pixel.

Not to scale: planet sizes and distances in the solar system are compressed so everything is visible, and moons orbit at their own slower clock. Earth uses NASA Blue Marble and Black Marble imagery (resized copies from the `three-globe` package) with made-up clouds. The other planets' surfaces are procedural, not real maps.

## Files

- `Planet_Sim/space-sim.js`: the whole simulation, no UI and no dependencies
- `Planet_Sim/earth-map.js`: the Earth images, optional. Without it Earth gets invented continents
- `Planet_Sim/index.html`: demo page with controls

## Using it in a screensaver

```html
<canvas id="c" style="position:fixed;inset:0;width:100%;height:100%"></canvas>
<script src="Planet_Sim/earth-map.js"></script>
<script src="Planet_Sim/space-sim.js"></script>
<script>
  new SpaceSim(document.getElementById('c'), { scene: 'solar', cycle: true }).start();
</script>
```

The options and methods are listed at the top of `Planet_Sim/space-sim.js`. It lowers its own resolution if the machine can't keep up.

## Demo controls

Drag to look around, scroll to zoom, `1` to `4` to pick a scene, space to pause, `F` for full screen.
