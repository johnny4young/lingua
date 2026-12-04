// Updated webhook route to use Polar.sh
import { handleWebhook } from './polar';

app.post('/webhooks/polar', (req, res) => {
  handleWebhook(req.body);
  res.status(200).send('OK');
});