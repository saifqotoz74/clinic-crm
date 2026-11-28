# clinic-crm

Lead and follow-up CRM for a clinic. Tracks every enquiry from first call to first visit, and makes sure nobody is forgotten.

Node API with no dependencies, Turso (libSQL) database, plain HTML/CSS/JS front end built for phones first. Companion to [clinic-hub](https://github.com/saifqotoz74/clinic-hub).

## What it does

- Lead pipeline: new, contacted, booked, visited, lost. Marking a lead lost needs a reason.
- Phone number is unique, so the same patient cannot be entered twice.
- Notes per lead, tasks with due dates, overdue list, dashboard counts.
- Audit log of every change. CSV export of leads, tasks and notes.
- Team page for the admin to add users and change roles.

## Roles

| Role | Can do |
|------|--------|
| admin | everything, reassign leads, manage users, export all |
| agent | add leads, claim unassigned leads, edit own leads, notes, tasks, export leads and tasks |
| viewer | read only, no export of notes, no Team page |

The first account created on a fresh database becomes admin.

## Run locally

```
node server.js          # SQLite file, http://localhost:3000
npm test                # 11+ backend tests
```

## Deploy (free)

1. Create a Turso database, copy its URL and a read/write token.
2. Import the repo in Vercel. Set `TURSO_URL`, `TURSO_TOKEN`, `SESSION_SECRET`.
3. Open the site and create the admin account.

## Limits

- Single clinic per database. No SMS or WhatsApp sending yet.
- Sessions are signed tokens kept in the browser.
