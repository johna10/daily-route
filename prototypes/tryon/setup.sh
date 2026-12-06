#!/usr/bin/env bash
# Fetch what the try-on prototype needs (not stored in git: ~200 MB). Run from this folder.
set -euo pipefail
cd "$(dirname "$0")"
ln -sfn ../../public/vendor vendor                                   # Human (body points), already in the app
npm pack @mediapipe/tasks-vision@1.3.0 --silent >/dev/null
mkdir -p mp && tar xzf mediapipe-tasks-vision-*.tgz -C mp && rm mediapipe-tasks-vision-*.tgz
curl -sfL -o mp/multiclass.tflite https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite
npm pack onnxruntime-web@1.20.1 --silent >/dev/null && mkdir -p ort && tar xzf onnxruntime-web-1.20.1.tgz -C ort && rm onnxruntime-web-1.20.1.tgz
curl -sfL -o isnet.onnx https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx
mkdir -p ph
echo "Done. Put base.jpg (you, full body) and garment photos (white.jpg, plaid.jpg) in ph/, then: python3 -m http.server 5055 and open t4.html"
