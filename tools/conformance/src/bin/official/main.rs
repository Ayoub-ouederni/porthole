//! Runs Ethereum's official state tests against `porthole-evm`.
//!
//! They come from <https://github.com/ethereum/execution-specs/releases>, archive
//! `fixtures.tar.gz`. Usage: `official <directory> [<part of a path>]`.

mod state_test;

use porthole_evm::Rules;
use rayon::prelude::*;
use serde_json::Value;
use state_test::Verdict;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut arguments = std::env::args().skip(1);
    let directory = arguments.next().expect("a directory with state tests");
    let filter = arguments.next().unwrap_or_default();
    // Failing host functions are part of the tests; their messages are not interesting.
    std::panic::set_hook(Box::new(|_| ()));

    let mut files = Vec::new();
    collect(Path::new(&directory), &mut files);
    files.retain(|file| file.to_string_lossy().contains(&filter));
    files.sort();
    let results: Vec<_> = files
        .par_iter()
        .flat_map_iter(|file| run_file(file))
        .collect();

    let mut counts: BTreeMap<&str, [usize; 4]> = BTreeMap::new();
    for (name, fork, verdict) in &results {
        let count = counts.entry(fork).or_default();
        match verdict {
            Verdict::Passed => count[0] += 1,
            Verdict::Invalid => count[1] += 1,
            Verdict::Refused(reason) => {
                count[2] += 1;
                println!("REFUSED {name}: {reason}");
            }
            Verdict::Failed(reason) => {
                count[3] += 1;
                println!("FAILED {name}: {reason}");
            }
        }
    }
    for (fork, [passed, invalid, refused, failed]) in &counts {
        println!(
            "{fork}: {passed} passed, {failed} failed, {refused} refused, \
             {invalid} without a valid transaction"
        );
    }
    if results.is_empty() || counts.values().any(|count| count[3] != 0) {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn collect(path: &Path, files: &mut Vec<PathBuf>) {
    if path.is_dir() {
        for entry in std::fs::read_dir(path).expect("a readable directory") {
            collect(&entry.expect("a directory entry").path(), files);
        }
    } else if path
        .extension()
        .is_some_and(|extension| extension == "json")
    {
        files.push(path.to_owned());
    }
}

fn run_file(file: &Path) -> Vec<(String, &'static str, Verdict)> {
    let text = std::fs::read_to_string(file).expect("a readable file");
    let tests: Value = serde_json::from_str(&text).expect("JSON");
    let mut results = Vec::new();
    for (name, test) in tests.as_object().expect("tests by name") {
        for (fork, rules) in [("Osaka", Rules::Osaka), ("Amsterdam", Rules::Amsterdam)] {
            let cases = test["post"].get(fork).and_then(Value::as_array);
            for case in cases.into_iter().flatten() {
                let verdict = std::panic::catch_unwind(|| state_test::run(test, rules, fork, case))
                    .unwrap_or_else(|panic| {
                        let message = panic.downcast_ref::<String>().cloned();
                        let message =
                            message.or(panic.downcast_ref::<&str>().map(|s| s.to_string()));
                        Verdict::Failed(format!("panic: {}", message.unwrap_or_default()))
                    });
                results.push((name.clone(), fork, verdict));
            }
        }
    }
    results
}
