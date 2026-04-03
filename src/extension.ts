import * as vscode from 'vscode';
import { findNodeAtLocation, parseTree, type Node, type ParseError } from 'jsonc-parser';

const EXTENSION_ID = 'packageJsonPrefixFolder';
const SUPPORTED_SELECTORS: vscode.DocumentSelector = [
  { language: 'json', pattern: '**/package.json' },
  { language: 'jsonc', pattern: '**/package.json' }
];
const DEFAULT_SECTION_PATHS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'resolutions',
  'pnpm.overrides'
] as const;

type RefreshReason = 'activate' | 'change' | 'manual';

interface ExtensionSettings {
  enabled: boolean;
  autoFoldOnOpen: boolean;
  minimumGroupSize: number;
  unscopedPrefixSegments: number;
  sections: string[];
  showInlineBadge: boolean;
}

interface DependencyEntry {
  name: string;
  sectionPath: string;
  startLine: number;
  endLine: number;
}

interface PrefixGroup {
  id: string;
  prefix: string;
  sectionPath: string;
  startLine: number;
  endLine: number;
  groupSize: number;
  hiddenCount: number;
  packageNames: string[];
}

interface DocumentState {
  groups: PrefixGroup[];
}

class PackageJsonPrefixFoldingProvider implements vscode.FoldingRangeProvider, vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();

  readonly onDidChangeFoldingRanges = this.onDidChangeEmitter.event;

  constructor(private readonly states: Map<string, DocumentState>) {}

  refresh(): void {
    this.onDidChangeEmitter.fire();
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  provideFoldingRanges(document: vscode.TextDocument): vscode.ProviderResult<vscode.FoldingRange[]> {
    const state = this.states.get(document.uri.toString());
    if (!state) {
      return [];
    }

    return state.groups.map(
      (group) => new vscode.FoldingRange(group.startLine, group.endLine, vscode.FoldingRangeKind.Region)
    );
  }
}

class PackageJsonPrefixFolder implements vscode.Disposable {
  private readonly states = new Map<string, DocumentState>();
  private readonly foldedGroups = new Map<string, Set<string>>();
  private readonly initializedDocuments = new Set<string>();
  private readonly refreshTimers = new Map<string, NodeJS.Timeout>();
  private readonly provider = new PackageJsonPrefixFoldingProvider(this.states);
  private readonly inlineDecorationType = vscode.window.createTextEditorDecorationType({
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    after: {
      color: new vscode.ThemeColor('descriptionForeground'),
      backgroundColor: new vscode.ThemeColor('editorInlayHint.background'),
      border: '1px solid',
      borderColor: new vscode.ThemeColor('editorInlayHint.foreground'),
      fontWeight: '600',
      margin: '0 0 0 1rem'
    }
  });

  constructor(context: vscode.ExtensionContext) {
    context.subscriptions.push(
      this.provider,
      this.inlineDecorationType,
      vscode.languages.registerFoldingRangeProvider(SUPPORTED_SELECTORS, this.provider),
      vscode.commands.registerCommand(`${EXTENSION_ID}.foldCurrent`, async () => {
        await this.foldCurrentEditor();
      }),
      vscode.commands.registerCommand(`${EXTENSION_ID}.unfoldCurrent`, async () => {
        await this.unfoldCurrentEditor();
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.handleActiveEditorChange(editor);
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        this.handleVisibleEditorsChange(editors);
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
        this.handleVisibleRangesChange(event);
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        this.handleDocumentOpen(document);
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.handleDocumentChange(event);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.handleDocumentClose(document);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        this.handleConfigurationChange(event);
      }),
      this
    );

    this.handleActiveEditorChange(vscode.window.activeTextEditor);
    for (const editor of vscode.window.visibleTextEditors) {
      this.handleVisibleEditorReady(editor);
    }
  }

  dispose(): void {
    for (const timer of this.refreshTimers.values()) {
      clearTimeout(timer);
    }
    this.refreshTimers.clear();
    this.states.clear();
    this.foldedGroups.clear();
    this.initializedDocuments.clear();
  }

  private async foldCurrentEditor(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.isSupportedDocument(editor.document)) {
      void vscode.window.showInformationMessage('Open a package.json file to use Package.json Prefix Fold.');
      return;
    }

    await this.refreshDocument(editor.document, 'manual');
  }

  private async unfoldCurrentEditor(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.isSupportedDocument(editor.document)) {
      return;
    }

    const groups = this.getManagedFoldedGroups(editor.document);
    if (!groups.length) {
      this.foldedGroups.delete(editor.document.uri.toString());
      this.updateEditorDecorations(editor);
      return;
    }

    await this.executeOnGroupSelections(editor, groups, 'editor.removeManualFoldingRanges');
    await vscode.commands.executeCommand('editor.unfold', {
      selectionLines: groups.map((group) => group.startLine)
    });

    this.foldedGroups.delete(editor.document.uri.toString());
    this.updateEditorDecorations(editor);
  }

  private handleActiveEditorChange(editor: vscode.TextEditor | undefined): void {
    if (!editor || !this.isSupportedDocument(editor.document)) {
      return;
    }

    this.scheduleRefresh(editor.document, 'activate');
  }

  private handleVisibleEditorsChange(editors: readonly vscode.TextEditor[]): void {
    for (const editor of editors) {
      if (this.isSupportedDocument(editor.document)) {
        this.handleVisibleEditorReady(editor);
        this.updateEditorDecorations(editor);
      }
    }
  }

  private handleVisibleRangesChange(event: vscode.TextEditorVisibleRangesChangeEvent): void {
    if (!this.isSupportedDocument(event.textEditor.document)) {
      return;
    }

    this.handleVisibleEditorReady(event.textEditor);
    this.updateEditorDecorations(event.textEditor);
  }

  private handleDocumentOpen(document: vscode.TextDocument): void {
    if (!this.isSupportedDocument(document)) {
      return;
    }

    this.scheduleRefresh(document, 'activate');
  }

  private handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
    if (!this.isSupportedDocument(event.document)) {
      return;
    }

    this.scheduleRefresh(event.document, 'change');
  }

  private handleDocumentClose(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const timer = this.refreshTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.refreshTimers.delete(key);
    }

    this.states.delete(key);
    this.foldedGroups.delete(key);
    this.initializedDocuments.delete(key);
  }

  private handleConfigurationChange(event: vscode.ConfigurationChangeEvent): void {
    if (!event.affectsConfiguration(EXTENSION_ID)) {
      return;
    }

    for (const document of vscode.workspace.textDocuments) {
      if (this.isSupportedDocument(document)) {
        this.scheduleRefresh(document, 'activate');
      }
    }
  }

  private scheduleRefresh(document: vscode.TextDocument, reason: RefreshReason): void {
    const key = document.uri.toString();
    const existingTimer = this.refreshTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const delay = reason === 'change' ? 180 : 40;
    const timer = setTimeout(() => {
      this.refreshTimers.delete(key);
      void this.refreshDocument(document, reason);
    }, delay);

    this.refreshTimers.set(key, timer);
  }

  private async refreshDocument(document: vscode.TextDocument, reason: RefreshReason): Promise<void> {
    if (!this.isSupportedDocument(document)) {
      return;
    }

    const settings = this.getSettings(document);
    const key = document.uri.toString();
    const previousManagedGroups = this.getManagedFoldedGroups(document);

    if (!settings.enabled) {
      this.states.delete(key);
      this.foldedGroups.delete(key);
      this.provider.refresh();
      this.refreshVisibleEditors(document);
      return;
    }

    const groups = this.collectPrefixGroups(document, settings);
    this.states.set(key, { groups });
    this.provider.refresh();

    const shouldAutoFold =
      reason === 'manual' ||
      (reason === 'activate' && settings.autoFoldOnOpen && !this.initializedDocuments.has(key)) ||
      (reason === 'change' && this.foldedGroups.has(key));

    const editor = this.findEditorForDocument(document);
    if (editor) {
      if (shouldAutoFold) {
        await this.applyManagedFolding(editor, groups, previousManagedGroups);
      } else {
        this.syncManagedStateAfterRefresh(document, groups);
        this.updateEditorDecorations(editor);
      }
    }

    this.refreshVisibleEditors(document);
  }

  private async applyManagedFolding(
    editor: vscode.TextEditor,
    groups: readonly PrefixGroup[],
    previousGroups: readonly PrefixGroup[] = []
  ): Promise<void> {
    const key = editor.document.uri.toString();
    this.initializedDocuments.add(key);

    if (!groups.length) {
      this.foldedGroups.delete(key);
      this.updateEditorDecorations(editor);
      return;
    }

    const groupsToClear = previousGroups.length ? previousGroups : groups;
    await this.executeOnGroupSelections(editor, groupsToClear, 'editor.removeManualFoldingRanges');
    await this.delay(25);
    await this.executeOnGroupSelections(editor, groups, 'editor.createFoldingRangeFromSelection');

    this.foldedGroups.set(
      key,
      new Set(groups.map((group) => group.id))
    );

    this.updateEditorDecorations(editor);
  }

  private syncManagedStateAfterRefresh(document: vscode.TextDocument, groups: readonly PrefixGroup[]): void {
    const key = document.uri.toString();
    if (!this.foldedGroups.has(key)) {
      return;
    }

    if (!groups.length) {
      this.foldedGroups.delete(key);
      return;
    }

    this.foldedGroups.set(
      key,
      new Set(groups.map((group) => group.id))
    );
  }

  private refreshVisibleEditors(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === key) {
        this.updateEditorDecorations(editor);
      }
    }
  }

  private updateEditorDecorations(editor: vscode.TextEditor): void {
    const settings = this.getSettings(editor.document);
    if (!settings.enabled || !settings.showInlineBadge || !this.isSupportedDocument(editor.document)) {
      editor.setDecorations(this.inlineDecorationType, []);
    } else {
      const groups = this.getManagedFoldedGroups(editor.document);
      if (!groups.length) {
        editor.setDecorations(this.inlineDecorationType, []);
      } else {
        const decorations: vscode.DecorationOptions[] = groups.map((group) => {
          const line = editor.document.lineAt(group.startLine);
          const anchor = line.range.end;
          return {
            range: new vscode.Range(anchor, anchor),
            hoverMessage: this.createHoverMessage(group),
            renderOptions: {
              after: {
                contentText: `${this.formatPrefix(group.prefix)}  hidden ${group.hiddenCount}`,
                color: new vscode.ThemeColor('descriptionForeground'),
                backgroundColor: new vscode.ThemeColor('editorInlayHint.background'),
                border: '1px solid',
                borderColor: new vscode.ThemeColor('editorInlayHint.foreground'),
                fontWeight: '600',
                margin: '0 0 0 1rem'
              }
            }
          };
        });

        editor.setDecorations(this.inlineDecorationType, decorations);
      }
    }

  }

  private getManagedFoldedGroups(document: vscode.TextDocument): PrefixGroup[] {
    const state = this.getDocumentState(document);
    const managedIds = this.foldedGroups.get(document.uri.toString());
    if (!state || !managedIds || !managedIds.size) {
      return [];
    }

    return state.groups.filter((group) => managedIds.has(group.id));
  }

  private getDocumentState(document: vscode.TextDocument): DocumentState | undefined {
    return this.states.get(document.uri.toString());
  }

  private collectPrefixGroups(document: vscode.TextDocument, settings: ExtensionSettings): PrefixGroup[] {
    const errors: ParseError[] = [];
    const root = parseTree(document.getText(), errors, {
      allowTrailingComma: true,
      disallowComments: false
    });

    if (!root) {
      return [];
    }

    const groups: PrefixGroup[] = [];
    for (const sectionPath of settings.sections) {
      const entries = this.collectSectionEntries(document, root, sectionPath);
      if (!entries.length) {
        continue;
      }

      groups.push(...this.buildGroupsForSection(entries, settings.minimumGroupSize, settings.unscopedPrefixSegments));
    }

    return groups;
  }

  private collectSectionEntries(
    document: vscode.TextDocument,
    root: Node,
    sectionPath: string
  ): DependencyEntry[] {
    const pathSegments = sectionPath.split('.');
    const sectionNode = findNodeAtLocation(root, pathSegments);

    if (!sectionNode || sectionNode.type !== 'object' || !sectionNode.children) {
      return [];
    }

    const entries: DependencyEntry[] = [];
    for (const propertyNode of sectionNode.children) {
      if (propertyNode.type !== 'property' || !propertyNode.children || propertyNode.children.length < 2) {
        continue;
      }

      const [keyNode] = propertyNode.children;
      if (typeof keyNode.value !== 'string') {
        continue;
      }

      const start = document.positionAt(propertyNode.offset);
      const end = document.positionAt(propertyNode.offset + propertyNode.length);
      entries.push({
        name: keyNode.value,
        sectionPath,
        startLine: start.line,
        endLine: end.line
      });
    }

    return entries;
  }

  private buildGroupsForSection(
    entries: readonly DependencyEntry[],
    minimumGroupSize: number,
    unscopedPrefixSegments: number
  ): PrefixGroup[] {
    const groups: PrefixGroup[] = [];
    let currentPrefix: string | undefined;
    let currentEntries: DependencyEntry[] = [];

    const flush = (): void => {
      if (!currentPrefix || currentEntries.length < minimumGroupSize) {
        currentPrefix = undefined;
        currentEntries = [];
        return;
      }

      const firstEntry = currentEntries[0];
      const lastEntry = currentEntries[currentEntries.length - 1];
      const packageNames = currentEntries.map((entry) => entry.name);
      groups.push({
        id: `${firstEntry.sectionPath}:${currentPrefix}:${firstEntry.startLine}:${lastEntry.endLine}`,
        prefix: currentPrefix,
        sectionPath: firstEntry.sectionPath,
        startLine: firstEntry.startLine,
        endLine: lastEntry.endLine,
        groupSize: currentEntries.length,
        hiddenCount: Math.max(currentEntries.length - 1, 0),
        packageNames
      });

      currentPrefix = undefined;
      currentEntries = [];
    };

    for (const entry of entries) {
      const prefix = this.getPackagePrefix(entry.name, unscopedPrefixSegments);
      if (!prefix) {
        flush();
        continue;
      }

      if (prefix === currentPrefix) {
        currentEntries.push(entry);
        continue;
      }

      flush();
      currentPrefix = prefix;
      currentEntries = [entry];
    }

    flush();
    return groups;
  }

  private getPackagePrefix(packageName: string, unscopedPrefixSegments: number): string | undefined {
    if (packageName.startsWith('@')) {
      const separatorIndex = packageName.indexOf('/');
      if (separatorIndex <= 0) {
        return undefined;
      }
      return packageName.slice(0, separatorIndex + 1);
    }

    const segments = packageName.split('-');
    if (segments.length <= unscopedPrefixSegments) {
      return undefined;
    }

    const prefix = segments.slice(0, unscopedPrefixSegments).join('-');
    return prefix ? `${prefix}-` : undefined;
  }

  private createHoverMessage(group: PrefixGroup): vscode.MarkdownString {
    const hover = new vscode.MarkdownString();
    hover.appendMarkdown(`**${this.formatPrefix(group.prefix)}** folds ${group.hiddenCount} hidden package entries.\n\n`);
    for (const packageName of group.packageNames) {
      hover.appendMarkdown(`- \`${packageName}\`\n`);
    }
    return hover;
  }

  private formatPrefix(prefix: string): string {
    return `${prefix}*`;
  }

  private getSettings(document: vscode.TextDocument): ExtensionSettings {
    const configuration = vscode.workspace.getConfiguration(EXTENSION_ID, document.uri);
    return {
      enabled: configuration.get<boolean>('enabled', true),
      autoFoldOnOpen: configuration.get<boolean>('autoFoldOnOpen', true),
      minimumGroupSize: Math.max(configuration.get<number>('minimumGroupSize', 2), 2),
      unscopedPrefixSegments: Math.max(configuration.get<number>('unscopedPrefixSegments', 1), 1),
      sections: configuration.get<string[]>('sections', [...DEFAULT_SECTION_PATHS]),
      showInlineBadge: configuration.get<boolean>('showInlineBadge', true)
    };
  }

  private isSupportedDocument(document: vscode.TextDocument): boolean {
    const fileName = document.uri.path.split('/').pop();
    return fileName === 'package.json' && (document.languageId === 'json' || document.languageId === 'jsonc');
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }

  private handleVisibleEditorReady(editor: vscode.TextEditor): void {
    const settings = this.getSettings(editor.document);
    const key = editor.document.uri.toString();
    if (!settings.enabled || !settings.autoFoldOnOpen || this.initializedDocuments.has(key)) {
      return;
    }

    this.scheduleRefresh(editor.document, 'activate');
  }

  private findEditorForDocument(document: vscode.TextDocument): vscode.TextEditor | undefined {
    const key = document.uri.toString();
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor && activeEditor.document.uri.toString() === key) {
      return activeEditor;
    }

    return vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === key);
  }

  private async executeOnGroupSelections(
    editor: vscode.TextEditor,
    groups: readonly PrefixGroup[],
    command: 'editor.createFoldingRangeFromSelection' | 'editor.removeManualFoldingRanges'
  ): Promise<void> {
    if (!groups.length) {
      return;
    }

    const originalSelections = editor.selections;
    const originalVisibleRange = editor.visibleRanges[0];

    try {
      editor.selections = groups.map((group) => this.toManualFoldSelection(editor.document, group));
      try {
        await vscode.commands.executeCommand(command);
      } catch {
        await vscode.commands.executeCommand(
          command === 'editor.createFoldingRangeFromSelection' ? 'editor.fold' : 'editor.unfold',
          { selectionLines: groups.map((group) => group.startLine) }
        );
      }
    } finally {
      editor.selections = originalSelections;
      if (originalVisibleRange) {
        editor.revealRange(originalVisibleRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    }
  }

  private toManualFoldSelection(document: vscode.TextDocument, group: PrefixGroup): vscode.Selection {
    const startLine = document.lineAt(group.startLine);
    const endLine = document.lineAt(group.endLine);
    return new vscode.Selection(startLine.range.end, endLine.range.end);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(new PackageJsonPrefixFolder(context));
}

export function deactivate(): void {}
