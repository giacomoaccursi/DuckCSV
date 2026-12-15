//@ts-check

'use strict';

const path = require('path');
const CopyPlugin = require('copy-webpack-plugin');

//@ts-check
/** @typedef {import('webpack').Configuration} WebpackConfig **/

/** @type WebpackConfig */
const extensionConfig = {
  target: 'node',
  mode: 'none',
  entry: './src/extension.ts',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'extension.js',
    libraryTarget: 'commonjs2'
  },
  externals: {
    vscode: 'commonjs vscode',
    bufferutil: 'commonjs bufferutil',
    'utf-8-validate': 'commonjs utf-8-validate',
  },
  resolve: {
    extensions: ['.ts', '.js', '.cjs'],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [{ loader: 'ts-loader' }]
      }
    ]
  },
  plugins: [
    new CopyPlugin({
      patterns: [
        { from: 'node_modules/@duckdb/duckdb-wasm/dist/duckdb-eh.wasm', to: 'duckdb-eh.wasm' },
        { from: 'node_modules/@duckdb/duckdb-wasm/dist/duckdb-node-eh.worker.cjs', to: 'duckdb-node-eh.worker.cjs' },
        // Bundled DuckDB extensions (downloaded + SHA-256 verified by `npm run fetch:extensions`)
        { from: 'vendor/duckdb-extensions', to: 'extensions' },
      ]
    })
  ],
  devtool: 'nosources-source-map',
  infrastructureLogging: { level: "log" },
};

/** @type WebpackConfig */
const workerConfig = {
  target: 'node',
  mode: 'none',
  entry: './src/workers/duckdb-worker.ts',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'duckdb-worker.js',
    libraryTarget: 'commonjs2'
  },
  externals: {
    bufferutil: 'commonjs bufferutil',
    'utf-8-validate': 'commonjs utf-8-validate',
  },
  resolve: {
    extensions: ['.ts', '.js', '.cjs'],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [{ loader: 'ts-loader' }]
      }
    ]
  },
  devtool: 'nosources-source-map',
};

/**
 * Native DuckDB, run in a child process (see src/workers/duckdb-native.ts).
 * @duckdb/node-api is not bundled: it loads the platform's native library
 * from node_modules, which a platform-specific VSIX ships (see
 * scripts/prepare-native-binding.js).
 * @type WebpackConfig
 */
const nativeConfig = {
  ...workerConfig,
  entry: './src/workers/duckdb-native.ts',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'duckdb-native.js',
    libraryTarget: 'commonjs2'
  },
  externals: {
    '@duckdb/node-api': 'commonjs @duckdb/node-api',
  },
};

/**
 * Reads the files DuckDB doesn't, in a worker thread (see src/workers/table-reader.ts).
 * @type WebpackConfig
 */
const readerConfig = {
  ...workerConfig,
  entry: './src/workers/table-reader.ts',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'table-reader.js',
    libraryTarget: 'commonjs2'
  },
};

module.exports = [extensionConfig, workerConfig, nativeConfig, readerConfig];
