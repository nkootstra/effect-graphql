---
"@nkootstra/effect-graphql": patch
---

A request with many values in its arguments gives others a turn in time. A field reads its arguments again for each object, and only objects and selections counted for a turn. So a query with a long list, many input objects with defaults or very long numbers below a list kept the process for up to seconds, and a deadline such as the `timeout` of the HTTP route came too late. Now a turn also ends after about 1,000 of these values. Up to 10 of each field are free, so requests with small arguments run as before. The exception is a value in the query for a scalar whose codec waits for something: what the field reads after it may not be free, so a batch of a loader can be split. An argument that is a variable does not have this problem.

The documentation now says that the codec of a scalar of your own has to limit its own work, for example with a maximum length.
