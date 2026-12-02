if (!process.env['FIRESTORE_EMULATOR_HOST']) {
  throw new Error('Falta FIRESTORE_EMULATOR_HOST: estas pruebas solo corren contra el emulador.');
}
process.env['GCLOUD_PROJECT'] = 'demo-micontainer';
delete process.env['MP_ACCESS_TOKEN'];
delete process.env['RESEND_API_KEY'];
