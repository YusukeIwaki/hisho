#!/bin/sh
# Packs the plugin for the "upload" route of each app. Each zip holds one top-level folder, hisho/.
#   dist/hisho-claude.zip   from plugins/hisho, for Claude: Customize > Plugins > Add > Upload plugin
#   dist/hisho-chatgpt.zip  from plugins/hisho-codex, for ChatGPT and platform.openai.com/plugins
# The two folders are kept apart because each directory refuses the other's manifests. Their
# skills are the same: edit plugins/hisho/skills, and this script copies them across.
set -eu
cd "$(dirname "$0")/.."
rm -rf plugins/hisho-codex/skills
cp -R plugins/hisho/skills plugins/hisho-codex/skills
cp plugins/hisho/LICENSE plugins/hisho-codex/LICENSE
rm -rf dist
mkdir -p dist/claude dist/chatgpt
cp -R plugins/hisho dist/claude/hisho
cp -R plugins/hisho-codex dist/chatgpt/hisho
(cd dist/claude && zip -qr ../hisho-claude.zip hisho -x '*.DS_Store')
(cd dist/chatgpt && zip -qr ../hisho-chatgpt.zip hisho -x '*.DS_Store')
rm -rf dist/claude dist/chatgpt
echo "dist/hisho-claude.zip"
echo "dist/hisho-chatgpt.zip"
