import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const secret = () => randomBytes(24).toString('hex');
if (existsSync('.env') || existsSync('realm-export.json')) throw Error('Local configuration already exists');
const realm = JSON.parse(readFileSync('realm.template.json','utf8'));
const env = { ADMIN_PASSWORD: secret() };
for (const client of realm.clients) {
  client.secret = secret();
  env['CLIENT_' + client.clientId.slice(-1).toUpperCase()] = client.secret;
}
for (const user of realm.users) {
  const value = secret();
  env['DEMO_' + user.username.toUpperCase()] = value;
  user.credentials = [{type:'password', value, temporary:false}];
  user.firstName = 'Demo';
  user.lastName = user.username;
  user.email = user.username + '@example.invalid';
  user.emailVerified = true;
}
writeFileSync('.env', Object.entries(env).map(([k,v])=>k+'='+v+'\n').join(''), {mode:0o600,flag:'wx'});
writeFileSync('realm-export.json', JSON.stringify(realm), {mode:0o644,flag:'wx'});
