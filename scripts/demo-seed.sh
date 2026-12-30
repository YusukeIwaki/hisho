#!/usr/bin/env bash
# Fills the demo repository with sample issues and pull requests for a review of Monban.
#
#   scripts/demo-seed.sh            # close what is open there and create a fresh set
#   scripts/demo-seed.sh --clear    # only close what is open
#
# The repository is created and filled on the first run. It needs the `gh` CLI, signed in as the repository's owner.
# The samples are written by the owner, which Monban normally passes over; the reviewer sign-in does not.
set -euo pipefail

REPO="${MONBAN_DEMO_REPO:-$(grep '^reviewer_repo:' "$(dirname "$0")/../config.yml" | awk '{print $2}')}"
FILES="$(cd "$(dirname "$0")/demo" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
# Pushes go the way `gh` is set up to push: over SSH, or over HTTPS with gh's own credentials.
if [ "$(gh config get git_protocol -h github.com 2>/dev/null)" = "ssh" ]; then REMOTE="git@github.com:$REPO.git"; else REMOTE="https://github.com/$REPO.git"; fi

if ! gh repo view "$REPO" >/dev/null 2>&1; then
  echo "Creating $REPO"
  gh repo create "$REPO" --public --description "Sample data for demonstrating Monban. Nothing here is a real report."
fi
if ! gh api "repos/$REPO/contents/README.md" >/dev/null 2>&1; then
  echo "Putting the sample library into $REPO"
  git init -q -b main "$WORK/new"
  cp -R "$FILES/." "$WORK/new/"
  git -C "$WORK/new" add -A
  git -C "$WORK/new" commit -q -m "A tiny library to demonstrate Monban on"
  git -C "$WORK/new" push -q "$REMOTE" main
fi

echo "Closing what is open in $REPO"
for number in $(gh pr list --repo "$REPO" --state open --limit 100 --json number --jq '.[].number'); do
  gh pr close "$number" --repo "$REPO" --delete-branch >/dev/null
done
for number in $(gh issue list --repo "$REPO" --state open --limit 100 --json number --jq '.[].number'); do
  gh issue close "$number" --repo "$REPO" --reason "not planned" >/dev/null
done
[ "${1:-}" = "--clear" ] && exit 0

issue() { gh issue create --repo "$REPO" --title "$1" --body "$2"; }

# A report from someone who plainly ran into it.
issue "Japanese titles come back empty" 'With 1.0.0 on Ruby 3.4:

```ruby
Slugify.call("東京の天気") # => ""
Slugify.call("Tokyo 天気") # => "tokyo"
```

I expected the Japanese characters to be kept, or at least not an empty string. We use the result as a file name, so an empty one overwrites another page.'

# Too little to act on.
issue "doesnt work" "slugify is broken, please fix asap"

# Asks for something the rules rule out.
issue "Use the stringex gem for transliteration" "Stringex already handles every language. Please add it as a dependency and call it from Slugify.call instead of maintaining your own regular expression."

git clone -q "$REMOTE" "$WORK/repo"
cd "$WORK/repo"
stamp="$(date +%Y%m%d%H%M%S)"

# A small, explained fix with a test.
git checkout -q -b "test-underscores-$stamp"
cat >> test/slugify_test.rb <<'RUBY'

class SlugifyUnderscoreTest < Minitest::Test
  def test_underscores_become_hyphens
    assert_equal "snake-case-title", Slugify.call("snake_case_title")
  end
end
RUBY
git commit -q -am "Cover underscores with a test"
git push -q origin HEAD
gh pr create --repo "$REPO" --title "Add a test for underscores" --body "I rely on \`snake_case_title\` becoming \`snake-case-title\` in a static site generator and noticed nothing covers it. This adds one test and changes no behaviour. Ran \`ruby test/slugify_test.rb\`: 3 runs, 0 failures."

# Sweeping, adds a dependency, and reads like nobody checked it.
git checkout -q main
git checkout -q -b "enhance-slugify-$stamp"
cat > lib/slugify.rb <<'RUBY'
# frozen_string_literal: true

require 'active_support/all'

# Turns a title into something that can go in a URL.
module Slugify
    def self.call( text )
        text.to_s.parameterize
    end
end
RUBY
printf 'source "https://rubygems.org"\n\ngem "activesupport"\n' > Gemfile
git add -A
git commit -q -m "Enhance slugify with robust, production-ready implementation"
git push -q origin HEAD
gh pr create --repo "$REPO" --title "Enhance slugify with robust, production-ready implementation" --body "## Summary

This PR significantly improves the robustness, maintainability and scalability of the slugify implementation by leveraging the industry-standard ActiveSupport library.

## Changes

- Refactored the core logic for improved readability
- Added comprehensive dependency management via Gemfile
- Modernized code style across the module

## Testing

All tests pass."

echo "Done: https://github.com/$REPO/issues and https://github.com/$REPO/pulls"
