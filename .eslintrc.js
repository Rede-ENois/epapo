module.exports = {
    extends: [
        '@jitsi/eslint-config'
    ],
    overrides: [
        {
            // The auth gateway runs in Node, not in the browser the root config
            // describes, and it is CommonJS loaded with require().
            files: [ 'deploy/auth-gateway/**/*.js' ],
            env: {
                browser: false,
                commonjs: true,
                node: true
            },
            parserOptions: {
                sourceType: 'script'
            }
        }
    ]
};
