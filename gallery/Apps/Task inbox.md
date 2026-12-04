---
app: Capture tasks and tick them off wherever they live in my notes
data:
  work:
    source: tasks
    from: Tasks
panels:
  - view: form
    title: Add to the inbox
    fields: {task: text}
    append: Tasks/Inbox
    line: "- [ ] {task}"
    label: Add
    shortcut: add
    alias: task
  - view: table
    title: Open
    source: work
    where: {done: false}
    sort: due
    columns: [text, name, due, done]
    edit: [done]
  - view: number
    title: Due this week
    source: work
    where: {done: false, due: this week}
    label: open tasks
  - view: number
    title: Done this week
    source: work
    where: {done: true, completed: this week}
    label: tasks done
  - view: list
    title: Done
    source: work
    where: {done: true}
    sort: -due
    limit: 10
    item: "{text} · {name}"
---
Every checkbox in the notes under Tasks, with undated ones first. New tasks are added as a line in
Tasks/Inbox, and ticking one in the table ticks it in its note. Done this week counts the tasks with
a done date (✅) in this week: the Tasks plugin writes one when you tick a task, and so does Gizmo on
a line that has a date of the Tasks plugin, such as 📅 2026-11-20. The link "Copy link to an app
shortcut" gives for Add, with `&task=…` on the end, adds one from outside Obsidian (a phone shortcut, say); a
link without the key a copied one carries asks before it runs. It asks to read the notes in Tasks, tick
tasks in them, and add lines to Tasks/Inbox.md.
