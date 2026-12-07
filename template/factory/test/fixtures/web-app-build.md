# Volunteer Sign-up Sheet

## What we're building

In one line: A web page where a school event organizer lists volunteer time slots and parents sign up through one shared link.

The problem today: Before the spring fair, Ms. Rivera texted 40 parents to fill 12 volunteer slots. Replies came in through three group chats and her email. Two parents showed up for the same 9 AM shift, and nobody took the 7 AM setup slot until the night before.

Where people use it: phone web browser and computer web browser.

## Why it matters (context, not build items)

These lines explain why the product matters. They are goals for after launch, not build items: build only what Done means and Rules nobody breaks ask for.

- Evidence the problem is real: For the spring fair: 40 texts sent, 3 group chats, 2 double-booked shifts, and 1 slot empty until the night before.
- What people do today instead: Group texts, a paper sheet at school pickup, and a shared spreadsheet that only some parents can open.
- Why now: The next fair is in March and the parent group voted to stop running sign-ups by text.
- Launch headline (as if it shipped today): Fill every volunteer slot with one link: no group texts, no double-booking.
- Goal: Organizers fill slots without chasing people. Signal: slots fill before the event with no extra texts. Target: 9 of 10 slots full 3 days before the event.
- Goal: Signing up is quick. Signal: volunteers finish on the first try. Target: most sign-ups take under 1 minute.

## Who uses it and main flows

- Organizer: lists the volunteer slots for one event, shares one link, and sees who signed up.
- Volunteer: picks an open slot that fits their day and signs up in under a minute.

How the app tells people apart: private links (whoever has the link can open that part).

- Main flow 1 (Create a sheet, organizer): open the home page -> type the event title, date and time zone -> add slots (task, start, end, people needed) -> press "Create sheet" -> see the sheet with a share link and a private organizer link.
- Main flow 2 (Sign up, volunteer): open the share link -> pick a slot that still has room -> type name and email -> press "Sign up" -> see "You're signed up" with the slot and its time.
- Main flow 3 (Check who is coming, organizer): open the private organizer link -> see every slot with names, emails and how full it is.

Stories in this build:

- Story S1 (organizer): I want to make a sign-up sheet with time slots, so that I can share one link instead of texting everyone.
- Story S2 (volunteer): I want to sign up for an open slot with my name and email, so that the organizer knows I am coming.
- Story S3 (organizer): I want to see who signed up for each slot, so that I can contact them and spot empty slots early.

Who can do what:

- Create a sheet: anyone who opens the home page.
- Sign up for a slot and see volunteer names: anyone with the share link. Anyone else sees: "Sheet not found" if the link is wrong.
- See volunteer emails: only the organizer, with the private organizer link. Anyone else sees: "This page needs the organizer link."

## Done means

- D1: Given someone is on the home page, when they type a title (1 to 80 characters), pick a date and a time zone, add 1 to 50 slots (each with a task name, a start and end time, and 1 to 20 people needed) and press "Create sheet", then they land on the new sheet's page, which shows every slot and two links to copy: a share link for volunteers and a private organizer link. (story S1)
- D2: Given someone is creating a sheet, when a slot has no task name, ends before it starts, or needs 0 or more than 20 people, and they press "Create sheet", then no sheet is made, a message next to that slot says what to fix, and everything they typed is still in the form. (story S1)
- D3: Given a slot needs 3 people and has 1, when a volunteer types the name "Ana Lopez" and the email "ana@example.com" on that slot and presses "Sign up", then they see "You're signed up for Bake sale table, Sat Mar 6, 9:00-11:00 AM (Chicago time)" and the slot shows "2 of 3 filled". (story S2)
- D4: Given a slot already has all the people it needs, when anyone opens the share link, then that slot shows "Full" and has no Sign up button. (story S2)
- D5: Given 2 volunteers have signed up for a slot that needs 3, when the organizer opens the private organizer link, then they see that slot with both names and emails and "2 of 3 filled", and every slot with nobody yet shows "Nobody yet". (story S3)
- D6: A sign-up with an empty name, a name over 60 characters, or an email without an @ is refused with a message next to that field, and what the volunteer typed stays in the form. (edge case: Wrong or missing input)
- D7: Signing up again for the same slot with the same email (ignoring capital letters and spaces at the ends) is refused with "You're already signed up for this slot." and the count does not change. (edge case: Same thing twice)
- D8: After the app is stopped and started again, every sheet, slot and sign-up is still there, and every slot shows the same count as before. (edge case: Still there later)
- D9: When two volunteers press Sign up for the last open spot at the same moment, one is signed up and the other sees "Sorry, this slot just filled up." (edge case: Two people at once)
- D10: Every form field on every page has a visible text label, and every button shows words, not only an icon. (quality: Accessibility)

## Rules nobody breaks

- R1: A slot never has more volunteers than its "people needed" number, even when two people sign up for the last spot at the same moment.
- R2: Volunteer emails appear only on the organizer page, reached with the private organizer link. They never appear on the share page, in the share link, or anywhere a volunteer can open.
- R3: Everything people type (titles, task names, names, emails) is shown exactly as typed, as plain text, and never runs as code in the page.
- R4: A sign-up the volunteer saw confirmed is never lost or counted twice, even if the app stops in the middle of saving.

## System design

None. Pick a simple design.

## Stack

pick for me

## Out of scope

- Accounts, logins or passwords.
- Sending emails, text messages or reminders.
- Editing or deleting a sheet or its slots after it is created.
- Waitlists for full slots.
- Repeating events or calendar invites.
- Payments or donations.
- Later, not in this build (story S4, volunteer): I want to cancel my own sign-up, so that my spot opens up for someone else.

## Risky areas

- Personal information: volunteer names and emails; only the organizer may see emails (R2).
- Who may see or change what: the public share link and the private organizer link show different things (R2).
- Many people changing the same thing at once: two volunteers taking the last spot in a slot (R1, R4).
- Text or files people add that others see: titles, task names and names are shown to everyone with the link (R3).

## Budget and limits

- At most 30 cards.
- At most 6 hours of build time. Then the factory stops and asks whether to go on.
- The full test suite runs in under 60 seconds.
- No real outside services: use fakes or stubs.
- Never deploy anywhere. It runs on this computer only.

## Notes for the builders

Quality bar (aim for these; they are not separate tests):

- Speed people feel: The share page shows its slots within 2 seconds on a phone, even with 50 slots and 200 sign-ups, and buttons react within 0.1 seconds.
- Phones and screens: Works in current Safari and Chrome on phones and computers, and fits a 360-pixel-wide screen with no sideways scrolling.
- Accessibility (more): Everything works with a keyboard alone, text contrast is at least 4.5 to 1, and pages still work with text zoomed to 200%.
- Languages and formats: English only; dates like "Sat Mar 6" and times like "9:00 AM".
- How many people at once: Up to 200 volunteers on one sheet and up to 30 people signing up in the same minute.

Edge cases to handle (no separate test):

- Empty screens: A brand-new sheet's organizer page says "Nobody has signed up yet. Share this link:" above the share link.
- Too few, too many, too long: After 50 slots the Add slot button is hidden and the form says "A sheet can have up to 50 slots."
- Something fails: If a sign-up cannot be saved or the connection drops, the volunteer sees "Could not sign you up. Please try again." and their name and email stay in the form.
- Someone tries what they may not do: Opening the organizer page with a wrong or changed private link shows "This page needs the organizer link." and no names or emails.
- Missing or old links: Opening a share link that does not exist shows "Sheet not found" with a link to the home page.
- First visit: The home page says what the app does in one sentence and has one "Create a sign-up sheet" button.
- Waiting: After pressing Sign up, the button says "Signing you up..." until the answer comes back.
- Time zones and dates: Slot times always show in the event's time zone with its name, for example "9:00-11:00 AM (Chicago time)", the same for every visitor wherever they are.
- Things that end or expire: Slots whose end time has passed show "Ended" and cannot be picked.
- Long lists: A sheet with 50 slots shows them all on one page in time order, with each slot's time first so people can scan it.
- Long or unusual text on screen: A 60-character name or task name wraps onto a second line; nothing is cut off or overlaps.
- Personal data: Volunteers are asked only for a name and an email; nothing else about them is kept.
- Misuse and spam: Private organizer links are long random codes that nobody can guess.

Things and words (use the same word for the same thing everywhere):

- Sheet: one event's sign-up page with its slots. Holds: event title (1 to 80 characters), date, time zone, 1 to 50 slots.
- Slot: one task at one time, like "Bake sale table, 9:00-11:00 AM"; say slot everywhere, never shift or spot. Holds: task name (1 to 60 characters), start time, end time, people needed (1 to 20).
- Sign-up: one volunteer in one slot. Holds: name (1 to 60 characters), email.
- Share link: the link volunteers open to sign up.
- Organizer link: the private link only the organizer keeps; it shows emails.

Look and feel: Plain and friendly, like a paper sign-up sheet on a clipboard: one column, big buttons, the school's blue (#1d4ed8) for the main button.

Sample data (made up, never real people):

- Event "Spring Fair" on Saturday, March 6, 2027, Chicago time.
- Slots: "Setup crew" 7:00-9:00 AM needs 4; "Bake sale table" 9:00-11:00 AM needs 3; "Cleanup" 2:00-3:00 PM needs 5.
- Volunteers: Ana Lopez (ana@example.com), Sam O'Neil (sam@example.com), Zoë Chen (zoe@example.com).

Keep these simple (known time sinks):

- Time zones: the organizer picks the event's time zone once; every time shows in that zone, with no converting to each visitor's zone.
- One sign-up form per slot; no shopping-cart style picking of many slots at once.

Open questions:

- Answered: Should volunteers see other volunteers' names on the share page? Answer: Yes, names only. Never emails.
- Still open: Should the organizer be able to print the list?

Assumptions:

- Each sheet is for one event on one day.
- Organizers keep their private link safe; if they lose it, they make a new sheet.

<!-- file: spec/flow.md -->

# User flows

1. Create a sheet (organizer): home page -> title, date and time zone -> add slots -> "Create sheet" -> the sheet with a share link and an organizer link.
2. Sign up (volunteer): share link -> pick an open slot -> name and email -> "Sign up" -> "You're signed up".
3. Check who is coming (organizer): organizer link -> every slot with names, emails and how full it is.

<!-- file: spec/flow.json -->

{
  "flows": [
    {
      "id": "F1",
      "name": "Create a sheet",
      "who": "organizer",
      "steps": [
        "Open the home page",
        "Type the event title, date and time zone",
        "Add slots",
        "Press \"Create sheet\"",
        "See the sheet with a share link and an organizer link"
      ]
    },
    {
      "id": "F2",
      "name": "Sign up",
      "who": "volunteer",
      "steps": [
        "Open the share link",
        "Pick a slot that still has room",
        "Type name and email",
        "Press \"Sign up\"",
        "See \"You're signed up\""
      ]
    },
    {
      "id": "F3",
      "name": "Check who is coming",
      "who": "organizer",
      "steps": [
        "Open the organizer link",
        "See every slot with names, emails and how full it is"
      ]
    }
  ]
}

<!-- file: spec/system-design.md -->

# System design

- One small web server that serves plain HTML pages.
- Sheets and sign-ups live in one JSON file on disk, saved safely (write a new file, then swap it in).
- Organizer links are long random codes.

<!-- file: spec/system-design.json -->

{
  "parts": [
    {
      "id": "web",
      "kind": "web server",
      "note": "serves plain HTML pages and the forms"
    },
    {
      "id": "store",
      "kind": "file store",
      "note": "one JSON file on disk, saved safely"
    }
  ],
  "links": [
    {
      "from": "web",
      "to": "store",
      "note": "reads and saves sheets and sign-ups"
    }
  ]
}

<!-- file: spec/build-options.md -->

# Build options

Existing codebase: none
Notes: none

<!-- file: spec/ideatobuild.json -->

{
  "source": "Idea to Build",
  "bundle": 1,
  "title": "Volunteer Sign-up Sheet"
}
