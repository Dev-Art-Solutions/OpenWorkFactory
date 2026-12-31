// The project's own QA configuration: Chromium, a JSON report, and a screenshot and trace
// kept for every failed test.
const port = Number(process.env.OWF_QA_PORT);
const baseURL = `http://127.0.0.1:${port}`;

export default {
  testDir: 'tests',
  testMatch: '**/*.pw.mjs',
  outputDir: 'qa-report/artifacts',
  reporter: [['json', { outputFile: 'qa-report/report.json' }]],
  retries: 0,
  workers: 1,
  timeout: 15_000,
  use: {
    baseURL,
    browserName: 'chromium',
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node server.mjs',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 15_000,
  },
};
