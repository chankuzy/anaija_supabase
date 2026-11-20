#!/usr/bin/env bash
# usage: TOKEN=... OTHER_TOKEN=... DESK=<desk slug> COMMUNITY=<ordinary community slug you can post in> bash scripts/desk_qa_smoke.sh
BASE="${BASE:-https://eqwcndxdbfljsjxsduid.supabase.co/functions/v1}"
Q='{"subtype":"question","content":{"title":"Smoke test question","body":"Safe to delete."}}'
call() { # label expected method path token body
  local out code
  out=$(curl -s -w '\n%{http_code}' -X "$3" "$BASE/$4" -H "Authorization: Bearer $5" -H 'Content-Type: application/json' ${6:+-d "$6"})
  code=$(echo "$out" | tail -n1)
  echo "[$code] (expect $2) $1"; echo "$out" | head -n -1 | cut -c1-200; echo
  LAST="$out"
}
call "question in an ordinary community" "422" POST "communities/post/$COMMUNITY" "$TOKEN" "$Q"
call "question as a plain profile post"  "422" POST "posts/store" "$TOKEN" "$Q"
call "question in the desk (member)"     "202" POST "communities/post/$DESK" "$TOKEN" "$Q"
PID=$(echo "$LAST" | grep -o '"post_id":[0-9]*' | grep -o '[0-9]*' | head -n1)
echo "post_id=$PID"; echo
call "comment as non-member"             "403 or 404" POST "comments/store/$PID" "$OTHER_TOKEN" '{"body":"should be blocked"}'
call "comment as member"                 "201" POST "comments/store/$PID" "$TOKEN" '{"body":"member reply"}'
