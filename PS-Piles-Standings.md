# PS Piles — Rank tab reference

Detailed rules for the Rank tab. For install, everyday use and maintenance, see
[README.md](../README.md).

## Weekly dashboard and group chat update

Rank opens with a weekly dashboard. Its three headline cards show the crew or
crews that cleared the most net piles in the selected Sunday–Saturday week,
the best average net clearance per completed shift in a separately selected
calendar month, and the building's **net PS change** for the week. Ties share
the two crew headlines. The month comparison defaults to the preceding
calendar month and can be changed without changing the selected week.

**Net PS change** is total EOS minus total SOS across every completed shift in
the week, for all crews together. It reads **Piles decreased** (green),
**Piles increased** (red) or **No net change**, and names no crew. Its **Area
of concern** is the area that grew (EOS above SOS over the week) on the most
crews, with the number of crews and the piles added on those crews. Total
growth breaks ties. An area is reported even when every crew cleared piles
overall; if no area grew on any crew, the card says **No area grew this week**.

The zero-centered weekly chart shows net clearance to the right and net pile
growth to the left. Four crew rows include average SOS, average EOS, weekly net
clearance and completed-shift counts; click a crew to open its existing area and
handoff detail. A shift contributes only when every measured area has SOS and
configured EOS counts. Incomplete and in-progress shifts never become zeroes.

The **Piles group chat update** subsection previews a short recap. It repeats
the week's **Net PS change** and the same **Area of concern**.
**Main area of the week** is the area with the largest aggregate net pile
reduction across all completed crew shifts in the selected week. The month
average, weekly and monthly sample counts, and the distinction between net
growth and gross incoming volume are included. **Copy chat text** places the
recap on the clipboard; **Save card PNG** downloads an image. Neither action
sends a group chat message.

Selecting **All weeks (month)** keeps the same dashboard and switches it to the
whole calendar month: **Month at a glance**, most cleared for the month, the
month's net PS change and area of concern, monthly net pile movement, the four
crew rows and a monthly group chat recap. The comparison month moves to the
selected month and can still be changed.

**Detailed rankings and metrics** expands the earlier podium and crew cards.
It stays collapsed until opened, in both the weekly and monthly views.

## Month → Week → Date navigation

Open **Rank** and use **Month → Week → Date**, followed by **Pull week** or
**Pull month**. The month dropdown shows month and year, with the past two years,
older saved months and any month selected through Date. Date can navigate to an
older month without importing it first. Changing the month keeps the day number
where possible and clamps it to the last valid day for shorter months.

The Week dropdown rebuilds for that month. **All weeks (month)** shows monthly
rankings; dated **Week 1–6** options show weekly rankings. Weeks run
Sunday–Saturday and include boundary weeks touching the selected month. For
example, September 2026 Week 1 is August 30–September 5, not September 1–7.
Choosing that week keeps Month on September and Date inside September. Changing
Date selects its month and week automatically. The ranking metric remains in a
secondary row. The pull buttons wrap neatly in the compact window.

**Pull week** checks the full selected Sunday–Saturday range, including any
month overlap. It is disabled in All weeks mode. **Pull month** checks only the
selected calendar month and switches the view to All weeks. Both preserve the
selected date, stop at the current operational date, and use the same saved-count
protection as other historical pulls. Future periods and blank weekly dates do
not issue report requests. **Cancel** is beside progress, even when More history
is closed. Only one history job can run at a time; its range controls are locked
until completion or cancellation.

Saved sheet dates are operational dates, so Saturday Nights belongs to Saturday
after midnight.

All four crews are shown: FHD, FHN, BHD and BHN. The detailed view uses a 2×2 tile
grid in the small window, or four tiles across when the floating window's content
is at least 850 px wide. Each tile shows its place, average SOS/EOS, net clearance,
strongest clearing area, biggest growing area and completed-shift sample count.
The podium shows second, first, third using the selected ranking metric. Tied
crews share their actual place; missing ranks are placeholders, not invented
winners. Empty periods have no podium. Clearance scoring is unchanged.

Click a tile or podium entry for its separate **Shift metrics** view. It replaces
the overview rather than stretching the tiles. Full details retain the two best
clearing/growing areas, average SOS, average EOS, average net cleared, period
total, every measured area, completed dates and inherited piles. **Back to tiles**
or **Escape** returns to the overview; Escape outside details still closes the
window. Keyboard focus returns to the selected tile. Very short windows or an
expanded More history form may still need scrolling; normal desktop overview sizes
fit all four compact tiles without stacking long records.

The building panel pools every completed shift record in the period. Average
SOS and EOS equal their respective sums divided by the number of completed
records; average net cleared is their difference. It does not average the four
crew averages equally. The panel identifies both the total-clearance leader
and the average-clearance leader, including ties.

- **Net cleared:** SOS minus the configured EOS count. Negative results are
  displayed as piles added.
- **Rank:** defaults to total net clearance, highest first. Switch **Rank: Avg
  cleared** to rank net clearance divided by completed shifts instead. Equal
  scores share a place. The selected metric is the score, with no additional
  composite weighting. Period totals and sample counts stay visible.
- **Clearance %:** total net clearance divided by total SOS piles. A zero SOS
  has no percentage.
- **Rank: PS generated:** sum EOS minus SOS over every completed shift in the
  selected Sunday–Saturday week or calendar month. Highest net growth ranks
  first. A positive score shows **PS generated**; a negative score shows
  **PS reduced**, and zero shows **0 net PS generated**. Reductions offset
  increases within the period. This is net pile growth, not gross incoming PS;
  arrivals and work processed cannot be separated from snapshot counts alone.
  Missing/incomplete records remain excluded, and ties share their place.
  Growing/cleared area figures in this mode are period totals. Shift details
  list total net generation for every measured area. If no crew has positive
  net growth, the building summary says **No net PS growth**. The existing
  total-cleared and average-cleared modes retain their calculations.
  Shifts with positive net growth use red warning cards, rank badges and podium
  entries. Reductions use green; zero or unavailable results use neutral badges.
  The **Why** breakdown reconciles the period's positive area changes and area
  reductions to its final net change, with the two largest growing areas named.
  It explains measured area contributions; operational causes are recorded in
  the Discrepancies review.
- **Area contributions:** each area's net clearance divided by the crew's
  completed shift count. These show what drove the measured result.
- **Handoff gap:** this SOS minus the previous shift's actual EOS, averaged
  only over complete matching handoffs. It is separate from ranked clearance.

Only sheets with SOS and the configured EOS for every recorded area qualify.
Missing EOS is in progress; partial endpoint coverage is incomplete. Unknown
values are never counted as zero. Records outside the selected period are excluded.

The view uses saved/imported PS Piles sheets or the currently shared snapshot.
In **Rank**, expand **More history**, choose a range, then **Pull / Update**:

- **This week / Last week:** Sunday–Saturday, relative to the current
  operational date. Before Sunday 07:00 Central, Saturday Nights still belongs
  to the previous week.
- **Selected week:** pick any date within the week to check.
- **This month:** the current Central-time calendar month.
- **Last 2 / 3 / 4 months:** include the current calendar month plus its previous
  one, two or three months. These are calendar months, not rolling 60/90/120 days.
- **Selected month:** pick any historical calendar month.

Only the selected-week/month options show their extra date picker. The form
previews the exact available range and stays hidden when **More history** is
collapsed. All presets include Days and Nights, counts 1–4, and stop at the
current operational date. Rank switches to the imported week or ending month;
multi-month pulls populate history but do not add a multi-month ranking period.
On the current operational date, only green/completed report links qualify; missing current
reports do not become EOS. Future dates are never requested. **Cancel** stops
the pull while keeping counts already saved.

Reports are checked one at a time, with a 250 ms pause between requests. A full
four-month scan can take several minutes. Progress shows reports checked,
saved, reused, and unavailable/not completed. Saved cells—including manual
corrections—are preserved; only missing cells are filled. Already imported
reports or complete saved columns are reused. Missing/empty reports create no
sheets and absent areas remain unknown. Sign-in redirects, timeouts and rate
limits stop the scan; retry retains prior progress through saved counts.

**Pull week**, **Pull month** and **Pull / Update** check for newly available
reports; they do not overwrite or re-fetch already saved columns. The separate **Pull live** control keeps its
existing current-shift refresh behavior.

When **MET** is enabled, the header and floating frame receive a subtle red
accent, both MET buttons turn red, and the countdown reads **MET EOS** with a
matching highlight. Turning MET off restores normal styling. The cue follows
the selected sheet and stays visible when minimized, in either light or dark
theme. No flashing is used. Pile-result colors, podium colors, ranking math and
forecast math are unchanged; MET still extends the planning cutoff by one hour.

Existing saved crew assignments are retained. New historical Days/Nights
reports are assigned FH/BH by the split-week schedule: FH Sun–Tue, BH Thu–Sat,
Wednesday alternating weekly. The source reports distinguish Days/Nights, not
FH/BH. Version 1.12.9 moved sheets saved under the older whole-week rule to the
correct crew once, without overwriting any existing sheet. Historical schedule
exceptions require checking the saved crew assignment. History controls are
unavailable in a read-only shared snapshot; imported counts remain local to
this Tampermonkey installation. Crews with no complete records are
shown without a rank. Rankings describe the available sample, not a staffing-
adjusted productivity score; MET, staffing and incoming workload can differ.

Update the existing Tampermonkey entry with `PS Piles.user.js`, save, then
refresh Count Portal. Keep one installed copy to preserve a single history.
