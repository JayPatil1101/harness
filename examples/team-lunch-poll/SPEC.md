# Team Lunch Poll

## What we're building

A tiny web app that helps a team pick where to eat lunch. Anyone can start a poll with a question and a few places to choose from, share the link, and watch the votes come in. It replaces the long chat threads where nobody can tell which place is winning. It runs on one computer on the office network. There are no accounts and no logins.

## Who uses it and main flows

- Organizer: starts a poll and shares the link with the team.
- Voter: opens the link, picks a place, and sees the results.

- Main flow 1 (start a poll): open the home page -> type a question and 2 to 6 options -> press "Create poll" -> see the poll page and a link to copy.
- Main flow 2 (vote): open the poll link -> type your name -> pick one option -> press "Vote" -> see the results with your vote counted.
- Main flow 3 (watch results): keep the poll page open -> new votes show up within 3 seconds without reloading the page.
- Main flow 4 (close): the organizer presses "Close poll" -> nobody can vote any more -> the page shows "Closed" and the winner.

## Done means

- D1: On the home page, a person can create a poll with a question (1 to 120 characters) and 2 to 6 options (1 to 60 characters each). They land on the poll page, which shows a link they can copy.
- D2: Creating a poll with fewer than 2 options, more than 6, an empty question or two options with the same text is refused with a clear message, and no poll is saved.
- D3: On the poll page, a person can type a name (1 to 40 characters), pick one option and vote. The results then show the count and percent for every option.
- D4: A second vote in the same poll with the same name (ignoring upper or lower case and spaces at the ends) is refused with "This name has already voted." The counts do not change.
- D5: An open poll page shows new votes within 3 seconds without a reload.
- D6: The organizer can close a poll. After that, every vote is refused with "This poll is closed", and the page shows "Closed" and the winning option (or "Tie" when the top options have the same count).
- D7: Polls and votes are kept in a local data file. After the server restarts, every poll, vote and closed state is still there.
- D8: Opening a poll link that does not exist shows a "Poll not found" page with a link back home, not an error screen.

## Rules nobody breaks

- R1: One vote per name per poll, even when two votes with the same name arrive at the same moment.
- R2: Only the person who created a poll can close it. The create step gives the organizer a secret close link; voters never see it, and it never appears in the poll page or in the results.
- R3: Text that people type (questions, options, names) is always shown as plain text, never run as code in the page.
- R4: A vote is never lost or counted twice, even if the server stops in the middle of saving. The data file is never left half-written.

## System design

- One small web server that serves the pages and a JSON API.
- Pages: home (create a poll), poll page (vote and results), "Poll not found".
- API: create poll, get poll with results, vote, close poll (needs the close secret).
- Live results: the poll page asks the server for fresh results every 2 seconds. No websockets needed.
- Data: one local file, `data/polls.json` (or SQLite if the planner prefers), written safely: write a temp file, then rename it over the old one.
- No outside services.

## Stack

pick for me

## Out of scope

- Logins, accounts or passwords.
- Email, chat or calendar integration.
- Ranked choice or voting for more than one option.
- Editing a poll after it is created.
- Deploying anywhere. It runs on this computer only.
- Phone apps. The web page just needs to work in a phone browser.

## Risky areas

- The close secret (R2): it must be hard to guess (at least 128 bits of randomness) and never shown to voters.
- Saving votes (R1, R4): two votes at once and a crash while saving.
- Showing typed text on the page (R3).

## Budget and limits

- At most 20 cards.
- At most 6 hours of build time.
- The full test suite runs in under 30 seconds.
- No real outside services: use fakes or stubs.
- Never deploy anywhere.

## Notes for the builders

- Keep the look plain: one column, readable on a phone, no design framework needed.
- Use made-up sample data in tests, for example a poll "Where should we eat on Friday?" with "Tacos", "Sushi" and "Pizza".
- How to run the finished app should be one command, written in the report.
