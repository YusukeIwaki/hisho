#!/bin/sh
# Packs the plugin for the "upload" route of each app. Each zip holds one top-level folder, hisho/.
#   dist/hisho-claude.zip   for Claude: Customize > Plugins > Add > Upload plugin
#   dist/hisho-chatgpt.zip  for ChatGPT, and for platform.openai.com/plugins
# ChatGPT counts every MCP file it finds as a server and accepts only one, so its zip leaves out
# the files only Claude and Codex read.
set -eu
cd "$(dirname "$0")/.."
rm -rf dist
mkdir -p dist/claude dist/chatgpt
cp -R plugins/hisho dist/claude/hisho
cp -R plugins/hisho dist/chatgpt/hisho
rm -rf dist/claude/hisho/plugin.json dist/claude/hisho/mcp.json dist/claude/hisho/.codex-plugin
rm -rf dist/chatgpt/hisho/.mcp.json dist/chatgpt/hisho/.claude-plugin dist/chatgpt/hisho/.codex-plugin
(cd dist/claude && zip -qr ../hisho-claude.zip hisho -x '*.DS_Store')
(cd dist/chatgpt && zip -qr ../hisho-chatgpt.zip hisho -x '*.DS_Store')
rm -rf dist/claude dist/chatgpt
echo "dist/hisho-claude.zip"
echo "dist/hisho-chatgpt.zip"
