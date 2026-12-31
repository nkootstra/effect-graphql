---
---

A fix for prepared operations, which are not released yet: a field with arguments no longer keeps a table that grows with the requests between two garbage collections. With 1,000 such fields, that was several MB for each operation.
