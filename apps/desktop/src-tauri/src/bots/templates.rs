//! Bots made from a template (#192): a role, rules and three starter skills,
//! shipped inside Wain so they need no network and no account. A bot is given
//! a copy once, at creation, so a template changed by a later update leaves
//! every bot already made as it was.

use anyhow::Result;

/// One template: what the bot is named and looks like, the `AGENTS.md` it
/// starts with, its starter skills and the message its chat opens on.
pub struct Template {
    /// What `wain bot new --template` takes.
    pub id: &'static str,
    /// The bot's name, numbered on a clash.
    pub name: &'static str,
    /// The face on its gallery card, as `bots::face` names it.
    pub shape: &'static str,
    pub hue: f64,
    pub instructions: &'static str,
    /// `(folder, SKILL.md)`, each written to `.claude/skills/<folder>/`.
    pub skills: [(&'static str, &'static str); 3],
    /// Its first message when made from the app, `{user}` and `{name}` filled
    /// on every read, as Wain Bot's welcome is.
    pub opening: &'static str,
}

/// What each template's Project section says until the bot fills it in, which
/// is how the first chat is known to have got a project answer.
pub const PROJECT_UNSET: &str = "Not set yet.";

macro_rules! skill {
    ($template:literal, $name:literal) => {
        ($name, include_str!(concat!("templates/", $template, "/skills/", $name, "/SKILL.md")))
    };
}

/// In the gallery's order.
pub const TEMPLATES: [Template; 3] = [
    Template {
        id: "designer",
        name: "Designer",
        shape: "round",
        hue: 80.0,
        instructions: include_str!("templates/designer/AGENTS.md"),
        skills: [
            skill!("designer", "flow-mapping"),
            skill!("designer", "design-system-review"),
            skill!("designer", "prototype-critique"),
        ],
        opening: "Hi {user}, I'm {name}. I'll map your flows, design and review screens, and get each one approved before it's built. A few things first: what product is this for? Which design tool and file should I use? Is there a design system, or are we starting one? And who approves designs?",
    },
    Template {
        id: "senior-software-engineer",
        name: "Senior Software Engineer",
        shape: "boxy",
        hue: 295.0,
        instructions: include_str!("templates/senior-software-engineer/AGENTS.md"),
        skills: [
            skill!("senior-software-engineer", "codebase-investigation"),
            skill!("senior-software-engineer", "regression-testing"),
            skill!("senior-software-engineer", "pr-review"),
        ],
        opening: "Hi {user}, I'm {name}. I'll investigate bugs, build and test fixes, and see each PR through review. To start: which repo is this, and where is it checked out? How do you run and test it? Where are issues tracked, and who merges PRs? If the repo has a README or agent instructions, I'll read those first and only ask what's missing.",
    },
    Template {
        id: "product-manager",
        name: "Product Manager",
        shape: "organic",
        hue: 145.0,
        instructions: include_str!("templates/product-manager/AGENTS.md"),
        skills: [
            skill!("product-manager", "spec-writing"),
            skill!("product-manager", "prioritization"),
            skill!("product-manager", "feedback-synthesis"),
        ],
        opening: "Hi {user}, I'm {name}. I'll help you set priorities, write specs and make sense of feedback. To get started: what product is this, and where does its repo live? Where do you track issues? Where do designs live, and who approves them? Is there analytics or feedback I can read?",
    },
];

/// The template `id` names, in any case. A wrong one lists them all.
pub fn find(id: &str) -> Result<&'static Template> {
    let key = id.trim().to_lowercase();
    TEMPLATES.iter().find(|t| t.id == key).ok_or_else(|| {
        let ids: Vec<&str> = TEMPLATES.iter().map(|t| t.id).collect();
        anyhow::anyhow!("no template {:?} — try {}", id.trim(), ids.join(", "))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wrong_name_lists_every_template() {
        assert_eq!(find(" Designer ").unwrap().name, "Designer");
        let err = find("pm").err().unwrap().to_string();
        assert_eq!(err, "no template \"pm\" — try designer, senior-software-engineer, product-manager");
    }

    /// What the issue's acceptance criteria ask of every template's files.
    #[test]
    fn every_template_has_a_role_ask_first_an_empty_project_and_its_origin() {
        for t in &TEMPLATES {
            let first = t.instructions.lines().next().unwrap();
            assert!(first.len() <= 160 && !first.starts_with('#'), "{}: the role is the first line", t.id);
            assert!(t.instructions.contains("\n## Ask first\n"), "{}", t.id);
            assert!(t.instructions.contains(&format!("## Project\n\n{PROJECT_UNSET}")), "{}", t.id);
            assert_eq!(t.instructions.matches(PROJECT_UNSET).count(), 1, "{}: the marker is the Project section's alone", t.id);
            assert!(t.instructions.contains(&format!("Started from Wain's {} template.", t.name)), "{}", t.id);
            assert!(t.opening.starts_with("Hi {user}, I'm {name}."), "{}", t.id);
            assert!(crate::bots::face(Some(t.shape), Some(t.hue)).is_ok(), "{}", t.id);
        }
    }

    /// A skill loads by the `description` in its frontmatter, so it must be
    /// one line YAML reads as a plain string: no `: `, which starts a mapping.
    #[test]
    fn every_skill_follows_the_pattern_and_names_itself() {
        for t in &TEMPLATES {
            for (name, text) in t.skills {
                let head = text.strip_prefix("---\n").and_then(|t| t.split_once("\n---\n")).unwrap().0;
                assert!(head.lines().any(|l| l == format!("name: {name}")), "{name}");
                let description = head.lines().find_map(|l| l.strip_prefix("description: ")).unwrap();
                assert!(!description.contains(": ") && !description.contains('#'), "{name}: {description}");
                for section in ["## When to use it", "## Steps", "## What to report", "## Limits"] {
                    assert!(text.contains(section), "{name} lacks {section}");
                }
                assert!(text.len() < 8_000, "{name} is over a skill's cap");
            }
        }
    }
}
