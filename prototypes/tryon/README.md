# Free 2D try-on prototype (ON HOLD since 2026-12-06)

Goal: Style & Grooming shows your real clothes on your real body, free, on the device, with no AI image generation.
The paid route (Gemini, `avatar/`) is switched off in the app (`G_AI_GEN = false`) because the Gemini key has no image
quota without billing.

**Not part of the app yet.** Firebase deploys only `public/`, so nothing here goes live.

## How it works

1. **Base body, once** (`base.js`): a full-body photo → 17 body points (Human / MoveNet, already in the app) and
   per-pixel classes from MediaPipe *selfie multiclass* (background, hair, body skin, face skin, clothes, accessories),
   with edges sharpened by a guided filter. ~0.4 s + 1.4 s on a laptop.
2. **Each garment, once** (`garment.js`): background removed with ISNet (DIS, Apache-2.0) in onnxruntime-web, ~11 s on a
   laptop in one thread. It handles white garments on fake "transparency" checkerboards, which colour rules can't.
   Landmarks of a front-view top: collar, shoulder tips (the corner of the outline), armpits (the gap under the sleeve,
   else estimated), cuffs, hem. A photo that cuts the garment off is continued by repeating its pattern (period from
   row matching, blended joins, buttons re-placed at their real spacing).
3. **Fitting** (`fit.js`):
   - The body of the top is moved onto your collar line, shoulders, armpits and waist with a thin-plate spline (tucked
     in at the belt).
   - Each sleeve is a strip along shoulder → elbow → wrist with set widths.
   - Parts are drawn as WebGL meshes with simple cylinder shading and a sleeve shadow.
   - Where your old top shows past the new one, it is filled with the new fabric's colour (pull-push). Inside the open
     collar it becomes shaded skin.
   - Head, neck, hands, watch and trousers are put back on top.

## Status

- Works: base analysis, garment cut-outs (both test shirts), landmarks, pattern continuation, fitting with tucked hem.
  The plaid shirt looked like a worn shirt.
- Last edits **not yet checked visually** (the run was stopped when the work was put on hold): smoother gap fill
  (bilinear push), shaded collar opening, a fabric fold above the waistband, outline clean-up (opening + biggest piece).
- Known gaps:
  - The white shirt's right sleeve/shoulder still looked rough.
  - Only tops for now. Still to do: trousers (waist → knees → ankles), jackets over tops, shoes on the feet.
  - The garment's drape doesn't change with the pose.

## Next steps when resumed

1. Run `t4.html` and check the last edits. Tune the shoulder width and the sleeve top width for loose shirts.
2. Bottoms: waistband, crotch and leg hems → hips, knees, ankles. Then outerwear (drawn over the top, open front),
   then shoes.
3. Put it in the app: the wizard's "base body" step (keep the photo checks), garment processing when an item is added
   (ISNet quantised to uint8, ~45 MB, cached after the first download), and the fitted look cached per outfit.
   This replaces `gAiFig`'s box placement, with the illustrated avatar kept as the fallback.

## Running it

```
./setup.sh                      # downloads MediaPipe, the segmenter model, onnxruntime-web and ISNet (~200 MB)
# put base.jpg (you, full body) and white.jpg / plaid.jpg (front photos of tops) in ph/
python3 -m http.server 5055     # then open http://localhost:5055/t4.html
```

`t1.html` shows the body analysis, `t2.html` the garment cut-outs and landmarks, and `t4.html` the fitted results.
Photos in `ph/` and the downloads are ignored by git.
