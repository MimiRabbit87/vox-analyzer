; Vox syntax highlighting for the native tree-sitter-vox grammar.
;
; Capture names follow the conventions Zed understands (a superset of the
; tree-sitter highlight names used by nvim and helix).

; ---------------------------------------------------------------------------
; Comments
; ---------------------------------------------------------------------------
(line_comment) @comment
(block_comment) @comment
(doc_comment) @comment.documentation

; ---------------------------------------------------------------------------
; Literals
; ---------------------------------------------------------------------------
(string) @string
(raw_string) @string.special
(interpolated_string) @string.special
(number) @number
(boolean) @boolean
(null) @constant.builtin

; ---------------------------------------------------------------------------
; Types
; ---------------------------------------------------------------------------
(primitive_type) @type.builtin
(type_identifier) @type

; Vox types are PascalCase by convention; identifiers never are.
((identifier) @type
 (#match? @type "^[A-Z][A-Za-z0-9_]*$"))

(class_declaration name: (identifier) @type)
(enum_declaration name: (identifier) @type)
(namespace_declaration (identifier) @namespace)
(template_prefix "typename" @keyword.type)

; ---------------------------------------------------------------------------
; Declarations
; ---------------------------------------------------------------------------
(function_declaration name: (identifier) @function)
(member_expression (_) (identifier) @property)
(call_expression (identifier) @function.call)
(call_expression (member_expression (_) (identifier) @function.call))
(generic_call_expression (type_name) @type)
(conversion_expression (primitive_type) @type.builtin)

(parameter name: (identifier) @variable.parameter)
(declarator name: (identifier) @variable)
(enum_member name: (identifier) @constant)

(self) @variable.builtin
(super) @variable.builtin

; ---------------------------------------------------------------------------
; Keywords
; ---------------------------------------------------------------------------
[
  "class"
  "struct"
  "interface"
  "enum"
  "namespace"
  "using"
  "extern"
  "signal"
  "template"
  "typename"
  "CanAppend"
  "Append"
] @keyword

[
  "public"
  "private"
  "protected"
  "static"
  "abstract"
  "override"
  "const"
  "friend"
  "modify"
  "ref"
] @keyword.modifier

[
  "if"
  "else"
  "for"
  "foreach"
  "in"
  "while"
  "do"
  "switch"
  "case"
  "default"
  "when"
  "is"
  "with"
  "try"
  "catch"
  "finally"
] @keyword.control

"return" @keyword.return
["break" "continue"] @keyword.control
["raise" "new" "typeof"] @keyword.operator

; ---------------------------------------------------------------------------
; Punctuation
; ---------------------------------------------------------------------------
["(" ")" "[" "]" "{" "}"] @punctuation.bracket
["," ";" ":" "."] @punctuation.delimiter

; ---------------------------------------------------------------------------
; Operators
; ---------------------------------------------------------------------------
(binary_expression operator: _ @operator)

[
  "="
  "+="
  "-="
  "*="
  "/="
  "%="
  "!"
  "~"
  "++"
  "--"
  "->"
  "?"
  "@"
  "&"
] @operator
