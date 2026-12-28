const { prepareTarget, mainIo } = require('./prepare-web-settings.cjs');

// A settings write makes Azure replace the SCM container some time later, and a package that is being
// uploaded at that moment is lost with it. Write only what differs, then wait for the replacement itself.
function desired(env) {
  const settings = { WEBSITE_RUN_FROM_PACKAGE: '1', SCM_DO_BUILD_DURING_DEPLOYMENT: 'false' };
  if (env.API_ENVIRONMENT && env.EXPECT_VERSION) Object.assign(settings, { BUILD_VERSION: env.EXPECT_VERSION, ENV: env.API_ENVIRONMENT });
  return { settings, remove: [] };
}

async function main(env) {
  if (!env.RG || !/^[A-Za-z0-9-]+$/.test(env.APP || '')) throw new Error('Missing or invalid deployment environment');
  const slot = env.SLOT || '';
  // No marker: it would also skip the later start check, which API deployments keep.
  // /home, because wwwroot belongs to the mounted package.
  const outcome = await prepareTarget(desired(env), mainIo(env, slot, null, false, '/home'), true);
  console.log(`API settings prepared for ${slot || 'production'} (${outcome}); no values logged.`);
}

module.exports = { desired };
if (require.main === module) main(process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
