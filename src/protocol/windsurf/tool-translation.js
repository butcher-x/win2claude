const JSON_SCHEMA = 'https://json-schema.org/draft/2020-12/schema';

const WIND_TOOL_SPECS = Object.freeze({
  ask_user_question: {
    description: 'Ask the user a question with predefined options.',
    input_schema: objectSchema({
      question: stringSchema('The question to ask the user'),
      options: arraySchema(objectSchema({
        label: stringSchema('Short label for the option'),
        description: stringSchema('Description for the option'),
      }, ['label', 'description']), 'Options for the user to choose from'),
      allowMultiple: { type: 'boolean', description: 'Whether the user can select multiple options' },
    }, ['question', 'options', 'allowMultiple']),
  },
  code_search: {
    description: 'Search the codebase with a Windsurf search subagent.',
    input_schema: objectSchema({
      search_folder_absolute_uri: stringSchema('Absolute folder path where the search should be performed'),
      search_term: stringSchema('Search problem statement for the subagent'),
    }, ['search_folder_absolute_uri', 'search_term']),
  },
  edit: {
    description: 'Performs exact string replacements in files.',
    input_schema: objectSchema({
      explanation: stringSchema('A description of the change to be made'),
      file_path: stringSchema('The absolute path to the file to modify'),
      old_string: stringSchema('The text to replace'),
      new_string: stringSchema('The text to replace it with'),
      replace_all: { type: 'boolean', description: 'Replace all occurrences of old_string' },
    }, ['explanation', 'file_path', 'old_string', 'new_string']),
  },
  edit_notebook: {
    description: 'Replaces or inserts a Jupyter notebook cell.',
    input_schema: objectSchema({
      absolute_path: stringSchema('Absolute path to the Jupyter notebook file'),
      cell_number: { type: 'integer', description: '0-indexed cell number to edit' },
      cell_id: stringSchema('Alternative to cell_number for targeting a specific cell'),
      new_source: stringSchema('New content for the cell'),
      cell_type: { type: 'string', enum: ['code', 'markdown'], description: 'Cell type' },
      edit_mode: { type: 'string', enum: ['replace', 'insert'], description: 'Edit operation' },
    }, ['absolute_path', 'new_source']),
  },
  find_by_name: {
    description: 'Search for files and subdirectories within a specified directory using fd.',
    input_schema: objectSchema({
      SearchDirectory: stringSchema('The directory to search within'),
      Pattern: stringSchema('Glob pattern to search for'),
      Excludes: arraySchema({ type: 'string' }, 'Glob patterns to exclude'),
      Type: stringSchema('Optional type filter: file, directory, or any'),
      MaxDepth: { type: 'integer', description: 'Maximum depth to search' },
      Extensions: arraySchema({ type: 'string' }, 'File extensions to include without leading dot'),
      FullPath: { type: 'boolean', description: 'Whether the full path must match the pattern' },
    }, ['SearchDirectory', 'Pattern']),
  },
  grep_search: {
    description: 'Search file contents with ripgrep.',
    input_schema: objectSchema({
      SearchPath: stringSchema('The directory or file to search'),
      Query: stringSchema('Search term or regular expression'),
      MatchPerLine: { type: 'boolean', description: 'Return matching line content instead of only files' },
      Includes: arraySchema({ type: 'string' }, 'Glob patterns to include or exclude'),
      CaseSensitive: { type: 'boolean', description: 'If true, perform a case-sensitive search' },
      FixedStrings: { type: 'boolean', description: 'If true, treat Query as a literal string' },
    }, ['SearchPath', 'Query']),
  },
  list_dir: {
    description: 'Lists files and directories in a given absolute directory path.',
    input_schema: objectSchema({
      DirectoryPath: stringSchema('The absolute path to the directory to list'),
    }, ['DirectoryPath']),
  },
  read_file: {
    description: 'Reads a file at the specified absolute path.',
    input_schema: objectSchema({
      file_path: stringSchema('The absolute path to the file to read'),
      offset: { type: 'integer', description: '1-indexed line number to start reading from' },
      limit: { type: 'integer', description: 'Number of lines to read' },
    }, ['file_path']),
  },
  read_url_content: {
    description: 'Read content from an HTTP or HTTPS URL.',
    input_schema: objectSchema({
      Url: stringSchema('URL to read content from'),
    }, ['Url']),
  },
  run_command: {
    description: 'Propose a shell command to run on the user system.',
    input_schema: objectSchema({
      Cwd: stringSchema('The current working directory for the command'),
      Blocking: { type: 'boolean', description: 'If true, block until the command finishes' },
      WaitMsBeforeAsync: { type: 'integer', description: 'Milliseconds to wait before sending a non-blocking command async' },
      SafeToAutoRun: { type: 'boolean', description: 'Whether the command is safe to run without approval' },
      CommandLine: stringSchema('The exact command line string to execute'),
    }, ['CommandLine']),
  },
  search_web: {
    description: 'Performs a web search with an optional domain filter.',
    input_schema: objectSchema({
      query: { type: 'string' },
      domain: stringSchema('Optional domain to prioritize'),
    }, ['query']),
  },
  write_to_file: {
    description: 'Create a new file with the supplied contents.',
    input_schema: objectSchema({
      TargetFile: stringSchema('The target file to create and write'),
      CodeContent: stringSchema('The contents to write to the file'),
      EmptyFile: { type: 'boolean', description: 'Set true to create an empty file' },
    }, ['TargetFile', 'CodeContent', 'EmptyFile']),
    stream_argument_field: 'CodeContent',
  },
});

const CLAUDE_TO_WIND = Object.freeze({
  Agent: {
    wind_name: 'code_search',
    to_wind: input => compact({
      search_folder_absolute_uri: input.search_folder_absolute_uri || input.path || input.cwd,
      search_term: input.prompt || input.description,
    }),
    to_claude: input => compact({
      description: 'Code search',
      prompt: [
        input.search_term,
        input.search_folder_absolute_uri ? `Search folder: ${input.search_folder_absolute_uri}` : '',
      ].filter(Boolean).join('\n\n') || 'Search the codebase.',
      subagent_type: 'Explore',
    }),
  },
  AskUserQuestion: {
    wind_name: 'ask_user_question',
    to_wind: input => {
      const question = Array.isArray(input.questions) ? input.questions[0] : null;
      return compact({
        question: question?.question,
        options: question?.options,
        allowMultiple: question?.multiSelect ?? false,
      });
    },
    to_claude: input => ({
      questions: [{
        question: input.question || '',
        header: 'Question',
        options: Array.isArray(input.options) ? input.options : [],
        multiSelect: !!input.allowMultiple,
      }],
    }),
  },
  Bash: {
    wind_name: 'run_command',
    to_wind: input => compact({
      Cwd: input.cwd,
      Blocking: input.run_in_background == null ? undefined : !input.run_in_background,
      WaitMsBeforeAsync: input.run_in_background ? 1000 : undefined,
      CommandLine: input.command,
    }),
    to_claude: input => compact({
      command: input.CommandLine,
      run_in_background: input.Blocking === false ? true : undefined,
    }),
  },
  Edit: {
    wind_name: 'edit',
    to_wind: input => compact({
      explanation: input.explanation || 'Apply requested edit',
      file_path: input.file_path,
      old_string: input.old_string,
      new_string: input.new_string,
      replace_all: input.replace_all,
    }),
    to_claude: input => compact({
      file_path: input.file_path,
      old_string: input.old_string,
      new_string: input.new_string,
      replace_all: input.replace_all,
    }),
  },
  Glob: {
    wind_name: 'find_by_name',
    to_wind: input => compact({
      SearchDirectory: input.path || '.',
      Pattern: input.pattern,
    }),
    to_claude: input => compact({
      pattern: input.Pattern,
      path: input.SearchDirectory,
    }),
  },
  Grep: {
    wind_name: 'grep_search',
    to_wind: input => compact({
      SearchPath: input.path || '.',
      Query: input.pattern,
      MatchPerLine: input.output_mode === 'content' ? true : undefined,
      Includes: input.glob ? [input.glob] : undefined,
      CaseSensitive: input['-i'] === true ? false : undefined,
      FixedStrings: input.fixed_strings,
    }),
    to_claude: input => compact({
      pattern: input.Query,
      path: input.SearchPath,
      glob: Array.isArray(input.Includes) ? input.Includes[0] : undefined,
      output_mode: input.MatchPerLine ? 'content' : undefined,
      '-i': input.CaseSensitive === false ? true : undefined,
    }),
  },
  NotebookEdit: {
    wind_name: 'edit_notebook',
    to_wind: input => compact({
      absolute_path: input.notebook_path,
      cell_id: input.cell_id,
      new_source: input.new_source,
      cell_type: input.cell_type,
      edit_mode: input.edit_mode === 'delete' ? undefined : input.edit_mode,
    }),
    to_claude: input => compact({
      notebook_path: input.absolute_path,
      cell_id: input.cell_id,
      new_source: input.new_source,
      cell_type: input.cell_type,
      edit_mode: input.edit_mode,
    }),
  },
  Read: {
    wind_name: 'read_file',
    to_wind: input => compact({
      file_path: input.file_path,
      offset: input.offset,
      limit: input.limit,
    }),
    to_claude: input => compact({
      file_path: input.file_path,
      offset: input.offset,
      limit: input.limit,
    }),
  },
  WebFetch: {
    wind_name: 'read_url_content',
    to_wind: input => compact({ Url: input.url }),
    to_claude: input => compact({
      url: input.Url,
      prompt: 'Extract the content relevant to the current task.',
    }),
  },
  WebSearch: {
    wind_name: 'search_web',
    to_wind: input => compact({
      query: input.query,
      domain: Array.isArray(input.allowed_domains) ? input.allowed_domains[0] : undefined,
    }),
    to_claude: input => compact({
      query: input.query,
      allowed_domains: input.domain ? [input.domain] : undefined,
    }),
  },
  Write: {
    wind_name: 'write_to_file',
    to_wind: input => compact({
      TargetFile: input.file_path,
      CodeContent: input.content ?? '',
      EmptyFile: input.content === '',
    }),
    to_claude: input => compact({
      file_path: input.TargetFile,
      content: input.EmptyFile ? '' : (input.CodeContent ?? ''),
    }),
  },
});

const WIND_TO_CLAUDE_DEFAULT = new Map(
  Object.entries(CLAUDE_TO_WIND).map(([claudeName, translation]) => [translation.wind_name, claudeName]),
);

export function translateToolDeclarationsForWindsurf(tools = []) {
  const declarations = [];
  const mapped = [];
  const omitted = [];
  const seenWindNames = new Set();

  for (const tool of tools || []) {
    if (tool?.kind !== 'client') continue;
    const translation = toolTranslationForClaudeName(tool.name);
    const windName = translation?.wind_name || (isNativeWindsurfToolName(tool.name) ? tool.name : null);
    if (!windName) {
      omitted.push(tool.name);
      continue;
    }
    if (seenWindNames.has(windName)) {
      mapped.push({ source: tool.name, target: windName, duplicate: true });
      continue;
    }
    const spec = WIND_TOOL_SPECS[windName];
    if (!spec) {
      omitted.push(tool.name);
      continue;
    }
    seenWindNames.add(windName);
    declarations.push({
      source_name: tool.name,
      name: windName,
      description: spec.description,
      input_schema: spec.input_schema,
      stream_argument_field: spec.stream_argument_field || null,
    });
    mapped.push({ source: tool.name, target: windName });
  }

  return { declarations, mapped, omitted };
}

export function translateClaudeToolUseToWindsurf(block = {}) {
  const translation = toolTranslationForClaudeName(block.name);
  if (!translation) {
    return {
      id: block.id,
      name: block.name,
      input: objectInput(block.input),
      translated: false,
    };
  }
  return {
    id: block.id,
    name: translation.wind_name,
    input: translation.to_wind(objectInput(block.input)),
    translated: true,
  };
}

export function translateWindsurfToolCallToClaude(tool = {}, requestIR = null) {
  const windName = tool.name || 'unknown_tool';
  const input = objectInput(tool.input);
  const claudeName = claudeToolNameForWindName(windName, requestIR);
  const translation = toolTranslationForClaudeName(claudeName);
  if (!translation || translation.wind_name !== windName) {
    return {
      id: tool.id,
      name: windName,
      input,
      translated: false,
    };
  }
  return {
    id: tool.id,
    name: claudeName,
    input: translation.to_claude(input),
    translated: true,
  };
}

export function isNativeWindsurfToolName(name) {
  return !!WIND_TOOL_SPECS[name];
}

function claudeToolNameForWindName(windName, requestIR = null) {
  const requestedNames = new Set((requestIR?.tools || [])
    .filter(tool => tool?.kind === 'client')
    .map(tool => tool.name));
  if (requestedNames.has(windName)) return windName;

  for (const [claudeName, translation] of Object.entries(CLAUDE_TO_WIND)) {
    if (translation.wind_name === windName && requestedNames.has(claudeName)) return claudeName;
  }

  return WIND_TO_CLAUDE_DEFAULT.get(windName) || windName;
}

function toolTranslationForClaudeName(name) {
  return CLAUDE_TO_WIND[name] || null;
}

function objectSchema(properties, required = []) {
  return {
    $schema: JSON_SCHEMA,
    type: 'object',
    properties,
    additionalProperties: false,
    required,
  };
}

function stringSchema(description) {
  return { type: 'string', description };
}

function arraySchema(items, description) {
  return { type: 'array', items, description };
}

function objectInput(input) {
  return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

function compact(value) {
  const out = {};
  for (const [key, item] of Object.entries(value || {})) {
    if (item !== undefined) out[key] = item;
  }
  return out;
}
