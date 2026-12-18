const express = require('express');
const config = require('./config');
const tokenRouter = require('./routes/token');

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok', appKey: config.appKey }));
app.use(tokenRouter);

app.listen(config.port, () => {
  console.log(`server-demo listening on http://localhost:${config.port}`);
});
