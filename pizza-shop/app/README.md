# Pizza shop app

Six Claude Code agents run a pizza shop: an Order Desk, two kitchens, a Manager and two drivers. A plain-code Orchestrator coordinates them through a shared Order Board. You are the customer.

```
npm install
npm start            # real agents, on this machine's Claude Code login: http://localhost:4310
npm run fake         # fake agents: offline and free
npm run online       # real agents, and put the shop online for a class through the relay (see ../relay/README.md)
npm test             # logic tests (fake agents)
npm run live-check   # a short run with real agents, no page
npm run test:e2e     # browser smoke test with fake agents (needs `playw`)
```

Open `http://localhost:4310/?solo` for the customer panel alone.

How it works, the settings and the test results are in the devlog: [../devlog/iteration-1/20261201-01-agent-shop-build.md](../devlog/iteration-1/20261201-01-agent-shop-build.md).
