# Open bugs

These were found by an independent review of the fix release in this branch (the commits after `19579fc`, which fixed the bugs the [application fixtures](../src/fixtures/) found). Each area was read by one reviewer and then re-checked by a second agent that tried to refute every finding and reproduced it itself. Only the findings that survived are listed. Fixed entries are removed.

"New" says whether the fix release introduced the bug (a regression or a broken new feature) or it was already there. The design choices the fixed bugs needed are recorded in [DECISIONS.md](DECISIONS.md).

No bugs are open. Every finding of the review has been fixed; each fix has a regression test in the suite, and the behaviour changes are in [UPGRADING.md](UPGRADING.md). When a new bug is found, list it here with a failing test, and remove the entry when it is fixed.
