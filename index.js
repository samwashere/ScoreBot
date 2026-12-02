require('dotenv').config();

if (!globalThis.crypto) {
  globalThis.crypto = require('crypto').webcrypto;
}

const restify = require('restify');
const { BotFrameworkAdapter } = require('botbuilder');
const { ScoreBot } = require('./bot');

const adapter = new BotFrameworkAdapter({
  appId: process.env.MicrosoftAppId,
  appPassword: process.env.MicrosoftAppPassword,
  channelAuthTenant: process.env.MicrosoftAppTenantId,
});

adapter.onTurnError = async (context, error) => {
  console.error('[onTurnError]', error);
  try {
    await context.sendActivity('Something went wrong. Please try again.');
  } catch (e) {
    console.error('[onTurnError] sendActivity failed:', e);
  }
};

const bot = new ScoreBot(adapter);

const server = restify.createServer();
server.use(restify.plugins.bodyParser());

// Teams / Bot Framework sends activity POSTs here
server.post('/api/messages', async (req, res) => {
  await adapter.processActivity(req, res, async (context) => {
    await bot.run(context);
  });
});

// Health check endpoint (useful for Azure App Service)
server.get('/health', async (_req, res) => {
  res.send(200, { status: 'ok' });
});

const port = process.env.PORT || 3978;
server.listen(port, () => {
  console.log(`ScoreBot listening on port ${port}`);
  console.log(`Messaging endpoint: http://localhost:${port}/api/messages`);
});
