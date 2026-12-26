/**
 * Token kinds for the Vox language (v2.1.0).
 *
 * Mirrors `tokenType.h` from the reference compiler, plus trivia kinds
 * (`Comment`) and an `Error` kind so the lexer never throws: a language
 * server must always be able to produce a token stream for incomplete code.
 */
export enum TokenKind {
    EndOfFile = "eof",

    Identifier = "identifier",
    Number = "number_literal",
    Float = "float_literal",
    String = "string_literal",
    Char = "char_literal",
    InterpolatedString = "interp",
    Comment = "comment",
    Error = "error",

    // ---- punctuation / operators ----
    Plus = "+",
    PlusPlus = "++",
    PlusEqual = "+=",
    Sub = "-",
    SubSub = "--",
    SubEqual = "-=",
    Mul = "*",
    MulEqual = "*=",
    Div = "/",
    DivEqual = "/=",
    Mod = "%",
    ModEqual = "%=",
    Less = "<",
    Greater = ">",
    LessEqual = "<=",
    GreaterEqual = ">=",
    EqualEqual = "==",
    NotEqual = "!=",
    Amp = "&",
    AmpAmp = "&&",
    Pipe = "|",
    PipePipe = "||",
    Caret = "^",
    Tilde = "~",
    Shl = "<<",
    Shr = ">>",
    Bang = "!",
    Question = "?",
    At = "@",
    LParen = "(",
    RParen = ")",
    LBrace = "{",
    RBrace = "}",
    LBracket = "[",
    RBracket = "]",
    Equal = "=",
    Semicolon = ";",
    Comma = ",",
    Dot = ".",
    Colon = ":",
    Arrow = "=>",
    ArrowRight = "->",
    NullCoalescing = "??",

    // ---- keywords ----
    KwInt = "int",
    KwInt8 = "int8",
    KwInt16 = "int16",
    KwInt32 = "int32",
    KwInt64 = "int64",
    KwUInt8 = "uint8",
    KwUInt16 = "uint16",
    KwUInt32 = "uint32",
    KwUInt64 = "uint64",
    KwByte = "byte",
    KwFloat = "float",
    KwDouble = "double",
    KwString = "string",
    KwBool = "bool",
    KwChar = "char",
    KwVoid = "void",
    KwAny = "any",
    KwConst = "const",
    KwRef = "ref",
    KwRaise = "raise",
    KwModify = "modify",
    KwStruct = "struct",
    KwTemplate = "template",
    KwTypename = "typename",
    KwClass = "class",
    KwNew = "new",
    KwSelf = "self",
    KwSuper = "super",
    KwStatic = "static",
    KwOverride = "override",
    KwWeak = "weak",
    KwAbstract = "abstract",
    KwPublic = "public",
    KwPrivate = "private",
    KwProtected = "protected",
    KwInterface = "interface",
    KwEnum = "enum",
    KwFor = "for",
    KwIf = "if",
    KwElse = "else",
    KwWhile = "while",
    KwDo = "do",
    KwForeach = "foreach",
    KwIn = "in",
    KwIs = "is",
    KwTypeof = "typeof",
    KwNamespace = "namespace",
    KwExtern = "extern",
    KwList = "List",
    KwDict = "Dict",
    KwFinalList = "FinalList",
    KwFinalDict = "FinalDict",
    KwTry = "try",
    KwCatch = "catch",
    KwFinally = "finally",
    KwBreak = "break",
    KwContinue = "continue",
    KwSwitch = "switch",
    KwCase = "case",
    KwDefault = "default",
    KwWith = "with",
    KwSignal = "signal",
    KwCanAppend = "CanAppend",
    KwAppend = "Append",
    KwOther = "other",
    KwFriend = "friend",
    /** 2.3.0 import form: `from <module> using <names>;`. */
    KwFrom = "from",
    /** 2.2.0: `delete obj`. */
    KwDelete = "delete",
    /** 2.2.0: `async T f()` and `await expr`. */
    KwAsync = "async",
    KwAwait = "await",
    /** 2.0.0: `tuple[A, B]` / `tuple<A, B>`. */
    KwTuple = "tuple",
    KwTrue = "true",
    KwFalse = "false",
    KwNull = "null",
    Using = "using",
    KwReturn = "return",
}

/** Keywords recognized by the reference lexer, mapped to their token kind. */
export const KEYWORDS: ReadonlyMap<string, TokenKind> = new Map([
    ["int", TokenKind.KwInt],
    ["int8", TokenKind.KwInt8],
    ["int16", TokenKind.KwInt16],
    ["int32", TokenKind.KwInt32],
    ["int64", TokenKind.KwInt64],
    ["uint8", TokenKind.KwUInt8],
    ["uint16", TokenKind.KwUInt16],
    ["uint32", TokenKind.KwUInt32],
    ["uint64", TokenKind.KwUInt64],
    ["byte", TokenKind.KwByte],
    ["float", TokenKind.KwFloat],
    ["double", TokenKind.KwDouble],
    ["string", TokenKind.KwString],
    ["bool", TokenKind.KwBool],
    ["char", TokenKind.KwChar],
    ["void", TokenKind.KwVoid],
    ["any", TokenKind.KwAny],
    ["const", TokenKind.KwConst],
    ["ref", TokenKind.KwRef],
    ["raise", TokenKind.KwRaise],
    ["modify", TokenKind.KwModify],
    ["struct", TokenKind.KwStruct],
    ["template", TokenKind.KwTemplate],
    ["typename", TokenKind.KwTypename],
    ["class", TokenKind.KwClass],
    ["new", TokenKind.KwNew],
    ["self", TokenKind.KwSelf],
    ["super", TokenKind.KwSuper],
    ["static", TokenKind.KwStatic],
    ["override", TokenKind.KwOverride],
    ["weak", TokenKind.KwWeak],
    ["abstract", TokenKind.KwAbstract],
    ["public", TokenKind.KwPublic],
    ["private", TokenKind.KwPrivate],
    ["protected", TokenKind.KwProtected],
    ["interface", TokenKind.KwInterface],
    ["enum", TokenKind.KwEnum],
    ["for", TokenKind.KwFor],
    ["if", TokenKind.KwIf],
    ["else", TokenKind.KwElse],
    ["while", TokenKind.KwWhile],
    ["do", TokenKind.KwDo],
    ["foreach", TokenKind.KwForeach],
    ["in", TokenKind.KwIn],
    ["is", TokenKind.KwIs],
    ["typeof", TokenKind.KwTypeof],
    ["namespace", TokenKind.KwNamespace],
    ["extern", TokenKind.KwExtern],
    ["using", TokenKind.Using],
    ["return", TokenKind.KwReturn],
    ["List", TokenKind.KwList],
    ["Dict", TokenKind.KwDict],
    ["FinalList", TokenKind.KwFinalList],
    ["FinalDict", TokenKind.KwFinalDict],
    ["try", TokenKind.KwTry],
    ["catch", TokenKind.KwCatch],
    ["finally", TokenKind.KwFinally],
    ["break", TokenKind.KwBreak],
    ["continue", TokenKind.KwContinue],
    ["switch", TokenKind.KwSwitch],
    ["case", TokenKind.KwCase],
    ["default", TokenKind.KwDefault],
    ["with", TokenKind.KwWith],
    ["signal", TokenKind.KwSignal],
    ["CanAppend", TokenKind.KwCanAppend],
    ["Append", TokenKind.KwAppend],
    ["other", TokenKind.KwOther],
    ["friend", TokenKind.KwFriend],
    ["from", TokenKind.KwFrom],
    ["delete", TokenKind.KwDelete],
    ["async", TokenKind.KwAsync],
    ["await", TokenKind.KwAwait],
    ["tuple", TokenKind.KwTuple],
    ["true", TokenKind.KwTrue],
    ["false", TokenKind.KwFalse],
    ["null", TokenKind.KwNull],
]);

/** Keywords that denote a built-in type, usable wherever a type is expected. */
export const BUILTIN_TYPE_KEYWORDS: ReadonlySet<TokenKind> = new Set([
    TokenKind.KwInt,
    TokenKind.KwInt8,
    TokenKind.KwInt16,
    TokenKind.KwInt32,
    TokenKind.KwInt64,
    TokenKind.KwUInt8,
    TokenKind.KwUInt16,
    TokenKind.KwUInt32,
    TokenKind.KwUInt64,
    TokenKind.KwByte,
    TokenKind.KwFloat,
    TokenKind.KwDouble,
    TokenKind.KwString,
    TokenKind.KwBool,
    TokenKind.KwChar,
    TokenKind.KwVoid,
    TokenKind.KwAny,
    TokenKind.KwList,
    TokenKind.KwDict,
    TokenKind.KwFinalList,
    TokenKind.KwFinalDict,
]);

/** Human readable name used by the CLI diagnostics. */
export function tokenKindName(kind: TokenKind): string {
    switch (kind) {
        case TokenKind.EndOfFile:
            return "end of file";
        case TokenKind.Identifier:
            return "identifier";
        case TokenKind.Number:
            return "number";
        case TokenKind.Float:
            return "float literal";
        case TokenKind.String:
            return "string literal";
        case TokenKind.Char:
            return "char literal";
        case TokenKind.InterpolatedString:
            return "interpolated string";
        case TokenKind.Comment:
            return "comment";
        case TokenKind.Error:
            return "invalid character";
        default:
            return kind;
    }
}

export type StringPart =
    | { kind: "text"; text: string; start: number; end: number }
    | { kind: "expr"; text: string; start: number; end: number };

export interface Token {
    kind: TokenKind;
    /** Exact source text of the token. */
    text: string;
    /** Decoded value for strings/chars/identifiers/numbers; same as text otherwise. */
    value: string;
    /** Inclusive start offset (UTF-16 code units). */
    start: number;
    /** Exclusive end offset (UTF-16 code units). */
    end: number;
    /** For interpolated strings: literal and `{expr}` segments with source ranges. */
    parts?: StringPart[];
    /** True when the literal was unterminated / otherwise malformed. */
    unterminated?: boolean;
}

export interface CommentToken extends Token {
    kind: TokenKind.Comment;
    /** `line` for `//`, `block` for `/- -/` and `/* *\/`. */
    style: "line" | "block";
    /** Comment body without the delimiters. */
    body: string;
    /** True when the comment is a documentation comment (`/- ... -/`). */
    doc: boolean;
}

export interface LexError {
    message: string;
    start: number;
    end: number;
}

export interface LexResult {
    tokens: Token[];
    /** Every comment in source order, including the ones between tokens. */
    comments: CommentToken[];
    errors: LexError[];
    /** True if the source ends inside a block comment / string. */
    unterminated: boolean;
}
