# Icon brief

The icon was produced in two steps, and the split is deliberate: **the model
supplied the drawing, the vector supplied the production constraints.**

## What was asked of the model

Prompt sent to ChatGPT (verbatim, from `docs/icon-brief.md` history):

> Create a flat vector app icon, 1024x1024, for a browser extension called
> "Chrome Agent Shell".
>
> The extension lets an AI agent drive your own browser while you watch it work: it
> draws a whale-blue frame around the page and a small dot exactly where it clicks.
>
> Design: a whale seen from the side. Geometric, calm, simplified — a single bold
> silhouette, not a detailed illustration and not a cartoon.
>
> Colour: deep whale blue #0C5C8C silhouette on a white rounded-square tile. Exactly
> one small amber dot #B45309 placed where the whale's eye is. That dot represents
> the agent's cursor and is the only accent colour in the whole image. Nothing else
> is coloured.
>
> Hard constraints: no gradients, no shadows, no 3D, no glow, no text, no letters,
> no numbers. Bold simple shapes only — the icon must still be recognisable at
> 16x16 pixels, so avoid thin lines and fine detail. Centered, generous padding,
> square format.

## What came back, measured

| Requirement | Generated | Verdict |
| --- | --- | --- |
| Whale blue `#0C5C8C` | `#24507B` (rgb 36,80,123) | **wrong** - ΔRGB 31.8, reads navy |
| Amber dot `#B45309` | `#B05F25` (rgb 176,95,37) | close, more brown than amber |
| No gradient | tile fades white → grey | **violated** - measured `#FBFAFA` at the top edge, grey at the bottom |
| No shadow | soft drop shadow under the tile | **violated** |
| Readable at 16 px | collapses to a blob; the eye disappears | **violated** |
| Single bold silhouette | good whale shape | **met** |

So the *shape* was right and the *engineering* was wrong - which is the usual
failure of generated icons, and the reason this document exists rather than a note
saying "asked the model, looked fine".

## What was done with it

1. The whale silhouette was extracted by colour, traced with `potrace` into a
   single path, and rebuilt on a 128 grid (`extension/media/icon.svg`).
2. Colours were set to the spec: `#0C5C8C` for the whale, `#B45309` for the dot.
3. The gradient and shadow were dropped: flat white tile, flat fills.
4. The whale was scaled to 112 of 128 px. The generated version filled about 60%
   of the tile; at 16 px that is a smudge. 112 gives 14 px of drawing.
5. The dot is drawn as a circle rather than traced, so its edge is round and its
   colour is exact.

## How to check it

```sh
node scripts/make-icons.mjs extension/media/icon.svg   # writes 16/32/48/128 + sheet
```

`docs/icon-review.png` is the contact sheet: 16 / 32 / 48 / 128 at 8× on both a
light and a dark strip, because a toolbar has both. Look at the 16 px tile, not the
128 - the 128 always looks fine.

Current result: 18 distinct colours survive at 16 px, 96.2% opaque (the rest is the
rounded corners). Previous hand-drawn version: 20 colours but an unreadable
silhouette, because the water line and fin turned to noise.

## Reproducing from scratch

`potrace` and `rsvg-convert` are required (`brew install potrace librsvg`).
The traced path is embedded in `icon.svg`; re-running the trace needs the original
generated PNG, which is not committed because it is not the artefact - the vector is.

## 2026-12-13 — the toolbar shows the full helm

The 16 and 32 px drawing used to be a four-spoke wheel, because eight spokes plus a hub
collapse at that size. The owner asked for the full ship's wheel in the toolbar anyway, so
`extension/media/icon-small.svg` is now the same eight-spoke helm as the large drawing, with
strokes thinned to keep the gaps open: ring 12, spokes 11, hub 9, and the four outer handle
ticks removed because they are sub-pixel at 16.

Measured after the change, rather than assumed:

- 16 px: 34.7% of the canvas opaque, 44 000 px of stroke colour, 23 colours after
  quantising. The lighter first attempt was 29.7% and 31 000 px.
- 32 px: all eight spokes and the hub are distinct. This is the size a 2x display uses in
  the toolbar, and the size the screenshot that prompted this came from.
- Both drawings fill the same box as before, 15 of 16 px and 28 of 32 px, so the icon does
  not appear to change size when Chrome swaps between 32 and 48.
- Honest limit: at 16 px it reads as a wheel with a busy centre, not as eight separate
  spokes. That is the cost of the full helm at that size, and it is a deliberate trade.

The gate `G-PanelStyle` still holds: same colour at both sizes (#2E7DB2), 3.60:1 on Chrome's
dark toolbar and 4.48:1 on a light one, and the glyph fills enough of its box.
