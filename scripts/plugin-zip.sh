#!/bin/sh
# Packs the plugin for the "upload" route of each app. Each zip holds one top-level folder, monban/.
#   dist/monban-claude.zip   from plugins/monban, for Claude: Customize > Plugins > Add > Upload plugin
#   dist/monban-chatgpt.zip  from plugins/monban-codex, for ChatGPT and platform.openai.com/plugins
# The two folders are kept apart because each directory refuses the other's manifests. Their
# skills are the same: edit plugins/monban/skills, and this script copies them across.
set -eu
cd "$(dirname "$0")/.."
rm -rf plugins/monban-codex/skills
cp -R plugins/monban/skills plugins/monban-codex/skills
cp plugins/monban/LICENSE plugins/monban-codex/LICENSE
rm -rf dist
mkdir -p dist/claude dist/chatgpt
cp -R plugins/monban dist/claude/monban
cp -R plugins/monban-codex dist/chatgpt/monban
(cd dist/claude && zip -qr ../monban-claude.zip monban -x '*.DS_Store')
(cd dist/chatgpt && zip -qr ../monban-chatgpt.zip monban -x '*.DS_Store')
rm -rf dist/claude dist/chatgpt
echo "dist/monban-claude.zip"
echo "dist/monban-chatgpt.zip"
