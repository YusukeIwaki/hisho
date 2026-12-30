#!/bin/sh
# Packs the plugin for the "upload" route of each app. Each zip holds one top-level folder, hisho/.
#   dist/hisho-claude.zip   for Claude: Customize > Plugins > Add > Upload plugin
#   dist/hisho-chatgpt.zip  for ChatGPT, and for platform.openai.com/plugins
# The skills are the same in both. The manifests ChatGPT reads live in plugins/chatgpt, apart
# from the plugin Claude installs: Claude's directory refuses a folder that holds them.
set -eu
cd "$(dirname "$0")/.."
rm -rf dist
mkdir -p dist/claude dist/chatgpt
cp -R plugins/hisho dist/claude/hisho
rm -rf dist/claude/hisho/.codex-plugin
cp -R plugins/chatgpt dist/chatgpt/hisho
cp -R plugins/hisho/skills plugins/hisho/LICENSE dist/chatgpt/hisho/
(cd dist/claude && zip -qr ../hisho-claude.zip hisho -x '*.DS_Store')
(cd dist/chatgpt && zip -qr ../hisho-chatgpt.zip hisho -x '*.DS_Store')
rm -rf dist/claude dist/chatgpt
echo "dist/hisho-claude.zip"
echo "dist/hisho-chatgpt.zip"
