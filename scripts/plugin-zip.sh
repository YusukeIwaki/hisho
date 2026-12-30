#!/bin/sh
# Packs the plugin into dist/hisho-plugin.zip, for the "upload" route in Claude and ChatGPT.
# The zip holds one top-level folder, hisho/, with the manifests at its root.
set -eu
cd "$(dirname "$0")/.."
rm -rf dist/hisho dist/hisho-plugin.zip
mkdir -p dist
cp -R plugins/hisho dist/hisho
(cd dist && zip -qr hisho-plugin.zip hisho -x '*.DS_Store')
rm -rf dist/hisho
echo "dist/hisho-plugin.zip"
